"""Turn directory records and extractions into `base`, the read-only input of the desk engine.

Values are normalised here (dates, amounts, yes/no) and every value that cannot be trusted as
read is listed under `doubts`, with the reason. The engine never sees raw text.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
from datetime import date
from typing import Any, Dict, List, Optional, Tuple

from . import names, pii
from .buildium import OwnerRecord, VendorRecord, WorkOrder
from .extract import Extraction, Field
from .parsing import parse_date, parse_money

# our field -> (field on the document, kind, required)
READS: Dict[str, Dict[str, Tuple[str, str, bool]]] = {
    "coi": {"name_ok": ("insured_name", "name", True), "effective": ("effective_date", "date", True),
            "expiry": ("expiry_date", "date", True),
            "gl_occurrence": ("per_occurrence_limit", "money", True),
            "gl_aggregate": ("aggregate_limit", "money", False),
            "auto": ("auto_limit", "money", False), "umbrella": ("umbrella_limit", "money", False),
            "workers_comp": ("workers_comp", "workers", False),
            "additional_insured": ("additional_insured", "company", False),
            "waiver": ("waiver_of_subrogation", "waiver", False)},
    "w9": {"name_ok": ("legal_name", "name", True), "tin": ("tin_last4", "tin", False),
           "signature": ("signature", "signed", False)},
    "trade_license": {"name_ok": ("licensee_name", "name", True),
                      "effective": ("issue_date", "date", False),
                      "expiry": ("expiry_date", "date", True)},
    "landlord_insurance": {"name_ok": ("insured_name", "name", True),
                           "effective": ("effective_date", "date", True),
                           "expiry": ("expiry_date", "date", True)},
    "management_agreement": {"name_ok": ("owner_name", "name", True),
                             "signature": ("signature", "signed", False)},
    "direct_deposit": {"name_ok": ("payee_name", "name", True),
                       "signature": ("signature", "signed", False)},
    "hoa_rules": {},
}
_NO = ("", "none", "n/a", "no", "nil", "not included", "not carried", "not covered", "excluded")


def _is_no(text: str) -> bool:
    return " ".join(text.lower().split()).strip(" .-") in _NO


_REFUSED = re.compile(r"\b(?:not|no|non|without|never|except|excluded|excludes|excluding|unsigned|blank|missing|"
                      r"pending|awaiting|tbd|declined)\b", re.IGNORECASE)


def _names_company(text: str, req: dict) -> bool:
    wanted = names.normalize(req["management_company"])
    return bool(wanted) and ((" %s " % wanted) in (" %s " % names.normalize(text))
                             or names.match(text, req["management_company"], **req["name_match"]) == "match")


def _value(kind: str, text: str, req: dict) -> Tuple[Any, Optional[str]]:
    """(normalised value, why it is unclear or None)."""
    if kind == "name":
        return None, None  # judged against each entity, see names below
    if kind == "date":
        d = parse_date(text)
        # "until further notice" is often written 12/31/9999; a person decides what that means
        return (d.isoformat(), None) if d and 1990 <= d.year < 2100 else (None, "unreadable")
    if kind == "money":
        if _is_no(text):
            return None, None
        n = parse_money(text)
        return (n, None) if n is not None else (None, "unreadable")
    if kind == "signed":
        if _is_no(text) or text.strip(" ()[].-").lower() in ("unsigned", "not signed", "blank"):
            return False, None
        return (False, "unclear") if _REFUSED.search(text) else (True, None)
    if kind == "tin":
        return len(text) == 4, None
    if kind == "company":
        if _is_no(text):
            return False, None
        return (False, "unclear") if _REFUSED.search(text) else (_names_company(text, req), None)
    if kind == "workers":
        if _is_no(text):
            return False, None
        good = bool(parse_money(text)) or ("statutory" in text.lower() and not _REFUSED.search(text))
        return (True, None) if good else (False, "unclear")
    if kind == "waiver":
        if _is_no(text):
            return False, None
        good = _names_company(text, req) and not _REFUSED.search(text)
        return (True, None) if good else (False, "unclear")
    raise ValueError(kind)


def _doubt(ex: Extraction, fld: Field, req: dict) -> Optional[str]:
    if fld.verified is False:
        return "not_on_page"
    if fld.confidence < req["min_confidence"]:
        return "hard_to_read"
    if fld.verified is None:
        return "scan"
    return None


def read_document(ex: Extraction, req: dict, entities: List[Tuple[str, str]], owner: Optional[str],
                  message: Optional[str], file: str) -> dict:
    values: Dict[str, Any] = {}
    raw: Dict[str, dict] = {}
    doubts: List[dict] = []
    doc_type = ex.doc_type if ex.doc_type_confidence >= req["min_confidence"] else "unknown"
    verdicts: Dict[str, str] = {}
    for name, (source, kind, required) in READS.get(doc_type, {}).items():
        fld = ex.get(source)
        text = fld.value.strip() if fld else ""
        if fld is None or not text:
            values[name] = None if kind in ("name", "date", "money") else False
            if required:
                doubts.append({"field": name, "why": "missing"})
            continue
        values[name], unclear = _value(kind, text, req)
        raw[name] = {"text": text, "line": fld.line, "page": fld.page,
                     "confidence": round(fld.confidence, 2)}
        why = unclear or _doubt(ex, fld, req)
        if why:
            doubts.append({"field": name, "why": why})
        if kind == "name":
            for eid, known in entities:
                v = names.match(text, known, **req["name_match"])
                if v != "mismatch":
                    verdicts[eid] = v
    if doc_type == "unknown":
        doubts.append({"field": "doc_type", "why": "unread"})
    key = "%s:%s" % (message or owner, ex.sha256)
    return {"id": "D" + hashlib.sha256(key.encode()).hexdigest()[:11], "entity_id": owner,
            "message_id": message, "doc_type": doc_type, "file": os.path.basename(file),
            "path": file, "sha256": ex.sha256, "route": ex.route, "values": values, "raw": raw,
            "doubts": doubts, "names": verdicts}


def reference(entity_id: str, salt: str) -> str:
    """Goes into message subjects so a reply finds its request. A matching hint, not a secret."""
    tag = hmac.new(salt.encode(), entity_id.encode(), hashlib.sha256).hexdigest()[:4]
    return "CD-%s-%s" % (entity_id.replace("-", ""), tag)


def reference_salt(req: dict) -> str:
    return os.environ.get("PMC_REFERENCE_SALT") or req["desk"]["reference_salt"]


def _fill(subject: str, salt: str) -> str:
    """Synthetic messages quote a reference as {ref:V-103}; real ones carry the text itself."""
    return re.sub(r"\{ref:([VO]-\d+)\}", lambda m: reference(m.group(1), salt), subject)


def load_inbox(folder: str, req: dict) -> List[dict]:
    path = os.path.join(folder, "messages.json")
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as fh:
        rows = json.load(fh)
    salt = reference_salt(req)
    return [{"id": m["id"], "from": m["from"], "subject": _fill(m["subject"], salt), "received": m["received"],
             "text": pii.mask(m["text"])} for m in rows]


def _iso(d: Optional[date]) -> Optional[str]:
    return d.isoformat() if d else None


def build(req: dict, vendors: List[VendorRecord], owners: List[OwnerRecord], jobs: List[WorkOrder],
          docs: List[dict], inbox: List[dict], needed: Dict[str, List[str]], notes: List[str]) -> dict:
    salt = reference_salt(req)
    props: Dict[str, dict] = {}
    for o in owners:
        for p in o.properties:
            props[p.property_id] = {"id": p.property_id, "address": p.address.split(",")[0],
                                    "type": p.kind, "units": p.units, "hoa": p.has_hoa,
                                    "hoa_name": p.hoa_name, "owner_id": o.entity_id}
    rows = []
    for j in jobs:
        if j.property_id not in props:
            notes.append("work order %s skipped: unknown property %s" % (j.order_id, j.property_id))
            continue
        rows.append({"id": j.order_id, "title": j.title, "vendor_id": j.vendor_id,
                     "property_id": j.property_id, "value": j.value, "start": j.start.isoformat(),
                     "end": j.end.isoformat(), "done": j.done})
    desk = req["desk"]
    return pii.mask_all({
        "company": req["management_company"], "window_days": req["reminder_window_days"],
        "trades": req["trades"], "property_types": sorted({p["type"] for p in props.values() if p["type"]}),
        "policy": {"override": desk["override"], "chase": desk["chase"],
                   "escalate_to": desk["escalate_to"]},
        "vendors": [{"id": v.entity_id, "name": v.name, "trade": v.trade, "email": v.email,
                     "ref": reference(v.entity_id, salt), "hold_in_buildium": v.dispatch_hold,
                     "insurance_expiration": _iso(v.insurance_expiration),
                     "license_expiration": _iso(v.license_expiration),
                     "license_number": v.license_number} for v in vendors],
        "owners": [{"id": o.entity_id, "name": o.name, "email": o.email,
                    "ref": reference(o.entity_id, salt),
                    "property_ids": [p.property_id for p in o.properties],
                    "needed": needed[o.entity_id]} for o in owners],
        "properties": sorted(props.values(), key=lambda p: p["id"]),
        "jobs": sorted(rows, key=lambda j: (j["start"], j["id"])), "docs": docs, "inbox": inbox,
        "notes": notes})
