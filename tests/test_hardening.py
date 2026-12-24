"""Regression tests for security and reliability fixes."""
import json
import os
import sqlite3
import sys
import threading
import types

import pytest

from conftest import AS_OF, ROOT, coi, make_ex
from pmcompliance import extract as extract_mod
from pmcompliance import pii, site
from pmcompliance.checks import check_document, evaluate
from pmcompliance.extract import ConfigError, _from_json, _verify, _write_fixture, extract
from pmcompliance.names import match
from pmcompliance.pipeline import documents_for, run_audit
from pmcompliance.store import Conflict, NotApproved, Store


def _queue_one(store, key="k1", **kw):
    args = dict(kind="document_request", channel="email", entity_id="V-1", entity_name="Acme",
                doc_type="coi", recipient="a@acme.example.com", subject="s", body="b")
    args.update(kw)
    return store.enqueue(key, **args)


# ------------------------------------------------------------------ evidence
def test_real_quote_for_an_invented_value_is_not_verified():
    line = "Each Occurrence: $500,000"
    ex = _from_json({"doc_type": "coi", "doc_type_confidence": 0.99, "fields": {
        "per_occurrence_limit": {"value": "$5,000,000", "page": 1, "line": line,
                                 "confidence": 0.99}}}, "x", "0", "text", "t")
    _verify(ex.fields, [line])
    assert ex.fields["per_occurrence_limit"].verified is False


@pytest.mark.parametrize("raw", [float("nan"), float("inf"), 7, -1, "high", None])
def test_unusable_confidence_counts_as_zero(req, raw):
    ex = _from_json({"doc_type": "coi", "doc_type_confidence": 0.99, "fields": {
        "expiry_date": {"value": "07/01/2027", "page": "x", "line": "l", "confidence": raw}}},
        "x", "0", "text", "t")
    assert ex.fields["expiry_date"].confidence == 0.0


def test_scan_is_never_accepted_on_model_confidence_alone(req):
    ex = coi(route="vision")
    assert all(f.confidence > 0.9 for f in ex.fields.values())
    f = check_document("V-1", "Acme Electric LLC", "coi", ex, req, AS_OF)
    assert f.status == "needs_review"
    assert any("read from a scan" in r for r in f.reasons)


def test_renewal_that_has_not_started_does_not_hide_a_lapse(req):
    lapsed, renewal = coi(expiry="10/31/2026"), coi(expiry="12/01/2027")
    lapsed.fields["effective_date"] = make_ex("coi", effective_date="10/31/2025").get("effective_date")
    renewal.fields["effective_date"] = make_ex("coi", effective_date="12/01/2026").get("effective_date")
    res = evaluate("vendor", "V-1", "Acme Electric LLC", "", "cleaning", ["coi"],
                   [lapsed, renewal], req, AS_OF)
    assert res.finding("coi").status == "expired" and res.dispatch_paused
    alone = evaluate("vendor", "V-1", "Acme Electric LLC", "", "cleaning", ["coi"], [renewal],
                     req, AS_OF)
    assert alone.finding("coi").status == "needs_review"
    assert "not in force until 2026-12-01" in alone.finding("coi").reasons


def test_different_legal_forms_are_not_the_same_company():
    assert match("Acme Electric LLC", "Acme Electric Inc.") == "review"
    assert match("Acme Electric LLC", "Acme Electric Co.") == "match"


# ----------------------------------------------------------------------- PII
@pytest.mark.parametrize("raw,leak", [
    ("SSN 000 00 0456", "000 00 0456"), ("EIN# 000000123", "000000123"),
    ("Tax ID number: 00 0000123", "00 0000123"), ("Acct #000000004321", "000000004321"),
])
def test_other_ways_to_print_a_tax_id_are_masked(raw, leak):
    out = pii.mask(raw)
    assert leak not in out and out.endswith(leak[-3:])


def test_recorded_live_result_is_masked_before_it_is_saved(tmp_path):
    _write_fixture(str(tmp_path), "abc", {"doc_type": "w9", "fields": [
        {"name": "tin_last4", "value": "00-0000777", "line": "EIN: 00-0000777"}]})
    assert "00-0000777" not in (tmp_path / "abc.json").read_text()


def test_payload_is_masked_in_the_database():
    store = Store(":memory:")
    i = _queue_one(store, payload={"note": ["TIN: 00-0000777"]})
    assert "00-0000777" not in store.get(i)["payload"]


# --------------------------------------------------------------------- input
@pytest.mark.parametrize("bad", ["../../etc", "V-1/../O-201", "*", "V-*", "", "V-1\n"])
def test_entity_id_cannot_leave_the_documents_folder(paths, bad):
    with pytest.raises(ValueError):
        documents_for(paths, bad)


def test_link_out_of_the_documents_folder_is_ignored(paths, tmp_path):
    outside = tmp_path / "secret.pdf"
    outside.write_bytes(b"%PDF-1.4")
    paths.data = str(tmp_path / "data")
    folder = tmp_path / "data" / "docs" / "V-1"
    folder.mkdir(parents=True)
    (folder / "ok.pdf").write_bytes(b"%PDF-1.4")
    os.symlink(str(outside), str(folder / "link.pdf"))
    assert [os.path.basename(p) for p in documents_for(paths, "V-1")] == ["ok.pdf"]


def test_text_from_a_document_cannot_break_out_of_the_page(paths):
    store = Store(paths.db)
    run = run_audit(paths, store, as_of=AS_OF)
    run.notes.append("</script><script>alert(1)</script><!--<script>__AS_OF__")
    html = open(site.write_site(run, store, os.path.join(paths.out, "site"))).read()
    assert "alert(1)" in html and "<script>alert(1)" not in html and "<!--<script" not in html


def test_one_failed_live_call_does_not_stop_the_audit(monkeypatch):
    path = os.path.join(ROOT, "data", "docs", "V-101", "coi.pdf")

    def boom(*_a, **_k):
        raise TimeoutError("secret detail")
    monkeypatch.setattr(extract_mod, "_live_extract", boom)
    ex = extract(path, "", mode="live")
    assert ex.doc_type == "unknown" and "TimeoutError" in ex.error
    assert "secret detail" not in ex.error


def test_live_mode_without_a_key_stops_the_run(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    with pytest.raises(ConfigError):
        extract(os.path.join(ROOT, "data", "docs", "V-101", "coi.pdf"), "", mode="live")


def test_live_call_is_bounded(monkeypatch):
    seen = {}

    class Client:
        def __init__(self, **kw):
            seen.update(kw)
            raise RuntimeError("stop here")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    monkeypatch.setitem(sys.modules, "anthropic", types.SimpleNamespace(Anthropic=Client))
    extract(os.path.join(ROOT, "data", "docs", "V-101", "coi.pdf"), "", mode="live")
    assert seen["timeout"] <= 120 and seen["max_retries"] <= 3


# --------------------------------------------------------- races and crashes
def test_two_people_deciding_at_once_leaves_one_decision(tmp_path):
    db = str(tmp_path / "s.db")
    i = _queue_one(Store(db))
    outcome, gate = [], threading.Barrier(2)

    def decide(name, approve):
        store = Store(db)
        gate.wait()
        try:
            store.decide(i, name, approve=approve)
            outcome.append(name)
        except Conflict:
            outcome.append(None)
        store.close()
    threads = [threading.Thread(target=decide, args=a) for a in (("A", True), ("B", False))]
    [t.start() for t in threads]
    [t.join() for t in threads]
    winner = [o for o in outcome if o]
    assert len(winner) == 1 and Store(db).get(i)["decided_by"] == winner[0]


def test_two_senders_deliver_once(tmp_path):
    db, box = str(tmp_path / "s.db"), str(tmp_path / "outbox.jsonl")
    first = Store(db)
    i = _queue_one(first)
    first.decide(i, "A")
    gate = threading.Barrier(4)

    def send():
        store = Store(db)
        gate.wait()
        try:
            store.send([i], box)
        except NotApproved:
            pass
        store.close()
    threads = [threading.Thread(target=send) for _ in range(4)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert len(open(box).read().splitlines()) == 1


@pytest.mark.parametrize("went_out", [True, False])
def test_crash_while_sending_is_settled_from_the_outbox(tmp_path, monkeypatch, went_out):
    from pmcompliance import store as store_mod
    clock = ["2026-11-13T09:00:00Z"]
    store = Store(str(tmp_path / "s.db"), clock=lambda: clock[0])
    box = str(tmp_path / "outbox.jsonl")
    i = _queue_one(store)
    store.decide(i, "A")
    real = store_mod._stub_send

    def crash(path, row):
        if went_out:
            real(path, row)
        else:
            with open(path, "a") as fh:
                fh.write('{"idem_key": "k')  # power cut in the middle of the line
        raise KeyboardInterrupt
    monkeypatch.setattr(store_mod, "_stub_send", crash)
    with pytest.raises(KeyboardInterrupt):
        store.send([i], box)
    assert store.get(i)["status"] == "sending"
    assert store.recover_sends(box) == {"sent": [], "requeued": []}  # could be in flight
    clock[0] = "2026-11-13T09:10:00Z"
    monkeypatch.setattr(store_mod, "_stub_send", real)
    settled = store.recover_sends(box)
    assert settled == ({"sent": [i], "requeued": []} if went_out else {"sent": [], "requeued": [i]})
    if not went_out:
        store.send([i], box)
    delivered = [x for x in open(box).read().splitlines() if x.endswith("}")]
    assert len(delivered) == 1 and json.loads(delivered[0])["idem_key"] == "k1"


def test_failed_send_goes_back_to_approved(tmp_path):
    store = Store(":memory:")
    i = _queue_one(store)
    store.decide(i, "A")
    (tmp_path / "dir").mkdir()
    with pytest.raises(OSError):
        store.send([i], str(tmp_path / "dir"))
    assert store.get(i)["status"] == "approved"


def test_database_from_the_first_version_is_upgraded(tmp_path):
    db = str(tmp_path / "old.db")
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE queue (id INTEGER PRIMARY KEY AUTOINCREMENT, idem_key TEXT NOT NULL "
                 "UNIQUE, kind TEXT, channel TEXT, entity_id TEXT, entity_name TEXT, doc_type TEXT, "
                 "recipient TEXT, subject TEXT, body TEXT, payload TEXT, status TEXT DEFAULT "
                 "'pending', created_at TEXT, decided_by TEXT, decided_at TEXT, sent_at TEXT)")
    conn.commit()
    conn.close()
    store = Store(db)
    i = _queue_one(store)
    store.decide(i, "A")
    assert store.send([i], str(tmp_path / "o.jsonl"))["sent"] == [i]
