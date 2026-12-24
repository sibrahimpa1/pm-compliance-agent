"""The audit pipeline: directory -> documents -> extraction -> facts -> drafts."""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from datetime import date
from typing import Dict, List, Optional, Tuple

from . import desk, pageview, snapshot
from .buildium import BuildiumAdapter, BuildiumApiClient, OwnerRecord, VendorRecord
from .checks import EntityResult, evaluate, load_requirements, required_docs, with_rules
from .extract import Extraction, Field, extract
from .store import Store


def _root() -> str:
    """Repo root: $PMC_ROOT, else the folder holding the package (editable
    install or checkout), else the current directory."""
    env = os.environ.get("PMC_ROOT")
    if env:
        return env
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return here if os.path.isdir(os.path.join(here, "data")) else os.getcwd()


REPO_ROOT = _root()
ENTITY_ID = re.compile(r"\A[VO]-\d{1,12}\Z")
MESSAGE_ID = re.compile(r"\AM-\d{1,12}\Z")


@dataclass
class Paths:
    data: str = os.path.join(REPO_ROOT, "data")
    config: str = os.path.join(REPO_ROOT, "config", "requirements.json")
    out: str = os.path.join(REPO_ROOT, "out")

    @property
    def docs(self) -> str:
        return os.path.join(self.data, "docs")

    @property
    def inbox(self) -> str:
        return os.path.join(self.data, "inbox")

    @property
    def fixtures(self) -> str:
        return os.path.join(self.data, "fixtures")

    @property
    def api(self) -> str:
        return os.path.join(self.data, "buildium", "api")

    @property
    def exports(self) -> str:
        return os.path.join(self.data, "buildium", "exports")

    @property
    def uploads(self) -> str:
        return os.path.join(self.out, "uploads")

    @property
    def db(self) -> str:
        return os.path.join(self.out, "state.db")

    @property
    def outbox(self) -> str:
        return os.path.join(self.out, "outbox.jsonl")


@dataclass
class AuditRun:
    as_of: date
    mode: str
    vendors: List[Tuple[VendorRecord, EntityResult]] = field(default_factory=list)
    owners: List[Tuple[OwnerRecord, EntityResult]] = field(default_factory=list)
    skipped: List[str] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)
    new_items: List[int] = field(default_factory=list)


def _pdfs(folder: str, root: str) -> List[str]:
    if not os.path.isdir(folder):
        return []
    inside = os.path.realpath(root) + os.sep
    found = [os.path.join(folder, n) for n in sorted(os.listdir(folder)) if n.lower().endswith(".pdf")]
    return [p for p in found if os.path.isfile(p) and os.path.realpath(p).startswith(inside)]


def documents_for(paths: Paths, entity_id: str) -> List[str]:
    """Files attached to the entity (in Buildium: the vendor/owner Files tab).

    The id comes from an API response or a CSV, so it is checked before it is
    used in a path, and links that lead out of the documents folder are ignored."""
    if not ENTITY_ID.match(entity_id):
        raise ValueError("invalid entity id %r" % entity_id)
    return _pdfs(os.path.join(paths.docs, entity_id), paths.docs)


def _corrected(ex: Extraction, doc: dict, state: dict, req: dict, name: str) -> Extraction:
    """The extraction as a reviewer confirmed it, for the document-level report."""
    review = state["docs"].get(doc["id"])
    if not review or review["status"] != "confirmed":
        return ex
    fields = {k: Field(f.value, f.page, f.line, 1.0, True) for k, f in ex.fields.items()}
    for ours, (source, kind, _required) in snapshot.READS[review["doc_type"]].items():
        v = review["values"].get(ours)
        old = fields.get(source)
        if kind == "name":
            text = name
        elif kind == "date":
            text = v or ""
        elif kind == "money":
            text = "$%d" % v if v else "None"
        elif kind == "company":
            text = req["management_company"] if v else "None"
        elif kind == "signed":
            text = (old.value if old and old.value else "signed") if v else ""
        else:
            continue
        fields[source] = Field(text, old.page if old else 1, old.line if old else "", 1.0, True)
    return Extraction(ex.path, ex.sha256, "text", ex.extractor, review["doc_type"], 1.0, fields)


def run_audit(paths: Paths, store: Store, as_of: Optional[date] = None, mode: str = "offline",
              api_available: bool = True, record: bool = False,
              follow: bool = False) -> AuditRun:
    fixed = as_of is not None
    today = as_of or date.today()
    req = load_requirements(paths.config)
    saved = store.desk()
    state = saved["state"] if saved else desk.new_state(req["rulesets"])
    ruleset = desk.ruleset_for(state, today.isoformat())
    req = with_rules(req, ruleset)
    adapter = BuildiumAdapter(BuildiumApiClient(paths.api, available=api_available), paths.exports)
    run = AuditRun(as_of=today, mode=mode)
    store.log("audit", "run_started", None, "for %s, %s" % (today.isoformat(), mode),
              ts=today.isoformat() + store.now()[10:] if fixed else None)

    vendors = []
    for rec in adapter.vendors():
        if not rec.active:
            run.skipped.append("%s %s (inactive in Buildium)" % (rec.entity_id, rec.name))
        elif rec.trade not in req["trades"]:
            run.skipped.append("%s %s (no requirements for trade %r)"
                               % (rec.entity_id, rec.name, rec.trade))
        else:
            vendors.append(rec)
    owners = adapter.owners()
    jobs = adapter.work_orders()
    entities = [(r.entity_id, r.name) for r in vendors] + [(o.entity_id, o.name) for o in owners]
    inbox = snapshot.load_inbox(paths.inbox, req)

    docs: List[dict] = []
    extracted: Dict[str, Extraction] = {}
    known = {r["doc_id"] for r in store.conn.execute("SELECT doc_id FROM pages")}

    def take(path: str, owner: Optional[str], message: Optional[str], shown: str) -> None:
        ex = extract(path, paths.fixtures, mode=mode, record=record, cache=store)
        doc = snapshot.read_document(ex, req, entities, owner, message, shown)
        if doc["id"] in extracted:
            return  # the same file attached twice
        docs.append(doc)
        extracted[doc["id"]] = ex
        if doc["id"] not in known:
            store.save_page(doc["id"], _render(path))

    uploads = store.uploads()
    for eid, _name in entities:
        for p in documents_for(paths, eid):
            take(p, eid, None, "docs/%s/%s" % (eid, os.path.basename(p)))
        for u in uploads:
            if u["entity_id"] == eid:
                take(os.path.join(paths.uploads, u["sha256"] + ".pdf"), eid, None,
                     "uploads/" + u["name"])
    for m in inbox:
        if not MESSAGE_ID.match(m["id"]):
            raise ValueError("invalid message id %r" % m["id"])
        for p in _pdfs(os.path.join(paths.inbox, m["id"]), paths.inbox):
            take(p, None, m["id"], "inbox/%s/%s" % (m["id"], os.path.basename(p)))

    needed = {o.entity_id: required_docs(req, "owner", has_hoa=o.has_hoa) for o in owners}
    base = snapshot.build(req, vendors, owners, jobs, docs, inbox, needed,
                          adapter.notes + ["skipped " + s for s in run.skipped])
    run.new_items = store.save_audit(base, state["rulesets"], today.isoformat(), fixed,
                                     started=today.isoformat() if follow else None)

    def files(eid: str, name: str) -> List[Extraction]:
        return [_corrected(extracted[d["id"]], by, state, req, name)
                for d in desk.docs_of(base, state, eid)
                for by in [desk.by_id(base["docs"], d["id"])]]

    for rec in vendors:
        mine = with_rules(req, ruleset, rec.trade)
        result = evaluate("vendor", rec.entity_id, rec.name, rec.email, rec.trade,
                          required_docs(mine, "vendor", trade=rec.trade), files(rec.entity_id, rec.name),
                          mine, today)
        for f in result.findings:
            store.record_status(rec.entity_id, f.doc_type, f.status)
        store.set_dispatch(rec.entity_id, result.dispatch_paused, "; ".join(
            "%s %s" % (f.label, f.status) for f in result.findings
            if f.blocks_dispatch and f.status in ("expired", "missing"))
            if result.dispatch_paused else "required documents valid again")
        run.vendors.append((rec, result))
    for owner in owners:
        detail = "; ".join(p.address.split(",")[0] + (" (HOA)" if p.has_hoa else "")
                           for p in owner.properties)
        result = evaluate("owner", owner.entity_id, owner.name, owner.email, detail,
                          needed[owner.entity_id], files(owner.entity_id, owner.name), req, today)
        for f in result.findings:
            store.record_status(owner.entity_id, f.doc_type, f.status)
        run.owners.append((owner, result))

    run.notes = adapter.notes
    store.log("audit", "run_finished", None, "%d vendors, %d owners, %d new drafts"
              % (len(run.vendors), len(run.owners), len(run.new_items)))
    return run


def _render(path: str) -> List[dict]:
    try:
        return pageview.render(path)
    except Exception:  # unreadable file: the reviewer still gets the entry, without a picture
        return []
