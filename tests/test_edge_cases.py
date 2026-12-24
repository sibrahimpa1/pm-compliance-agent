"""Real-world input and awkward moments: odd dates and names, unassigned jobs, changes made elsewhere."""
import copy
import json
import os
import shutil
import subprocess
from datetime import date

import pytest

from conftest import AS_OF, ROOT, coi, make_ex, open_desk
from pmcompliance import desk, names, pack, snapshot
from pmcompliance.buildium import BuildiumAdapter, BuildiumApiClient
from pmcompliance.pipeline import Paths, run_audit
from pmcompliance.store import Store
from test_server import web  # noqa: F401

MANAGER = {"name": "Dana Whitfield", "role": "manager"}
CTX = {"today": "2026-11-13", "now": "2026-11-13T10:00:00Z"}


def node(script, value):
    if not shutil.which("node"):
        pytest.skip("node is not installed")
    done = subprocess.run(["node", "-e", "const E = require(%s);const x = JSON.parse(require('fs').readFileSync(0));"
                           "process.stdout.write(JSON.stringify(%s))"
                           % (json.dumps(os.path.join(ROOT, "pmcompliance", "web", "engine.js")), script)],
                          input=json.dumps(value), capture_output=True, text=True, check=True)
    return json.loads(done.stdout)


def at(day):
    return {"today": day, "now": day + "T10:00:00Z"}


# ------------------------------------------------------------------ what people type
def test_amounts_as_people_type_them():
    typed = ["", "1000000", "1,000,000", "$1,000,000.00", "1M", "1.5m", "500k", " $ 2 000 000 ", "-5", "one", "1,00", "1e9"]
    assert node("x.map(E.parseAmount)", typed) == [
        0, 1000000, 1000000, 1000000, 1000000, 1500000, 500000, 2000000, None, None, None, None]


def test_a_certificate_needs_a_start_date(paths):
    base, state = open_desk(paths)
    scan = next(d for d in base["docs"] if d["file"] == "scan_0042.pdf")
    values = {"name_ok": True, "effective": None, "expiry": "2027-03-31", "gl_occurrence": 1000000,
              "gl_aggregate": 2000000, "auto": 1000000, "umbrella": None, "workers_comp": True,
              "additional_insured": True, "waiver": False}
    with pytest.raises(desk.Refused, match="start date"):
        desk.apply(base, state, CTX, MANAGER, "review_doc",
                   {"doc_id": scan["id"], "doc_type": "coi", "values": values})


# ----------------------------------------------------------------- what documents say
def test_a_date_no_policy_can_have_goes_to_a_person(req):
    for text in ("12/31/9999", "01/01/0001"):
        d = snapshot.read_document(coi(expiry=text), req, [("V-1", "Acme Electric LLC")], "V-1", None, "x.pdf")
        assert d["values"]["expiry"] is None
        assert {"field": "expiry", "why": "unreadable"} in d["doubts"]


@pytest.mark.parametrize("text", ["Not signed", "Unsigned", "blank", "Awaiting signature", "(not yet signed)"])
def test_a_note_about_a_missing_signature_is_not_a_signature(req, text):
    ex = make_ex("w9", legal_name="Acme Electric LLC", tin_last4="6789", signature=text)
    d = snapshot.read_document(ex, req, [("V-1", "Acme Electric LLC")], "V-1", None, "x.pdf")
    assert d["values"]["signature"] is False


@pytest.mark.parametrize("text", ["Sample Residential Management LLC is NOT an additional insured",
                                  "Does not include Sample Residential Management LLC"])
def test_a_refusal_that_names_us_is_not_cover(req, text):
    ex = coi(ai=text)
    ex.fields["waiver_of_subrogation"] = copy.deepcopy(ex.fields["additional_insured"])
    d = snapshot.read_document(ex, req, [("V-1", "Acme Electric LLC")], "V-1", None, "x.pdf")
    assert not d["values"]["additional_insured"] and not d["values"]["waiver"]
    assert {"additional_insured", "waiver"} <= {x["field"] for x in d["doubts"]}


def test_names_that_differ_where_it_matters():
    assert names.match("李 Plumbing", "王 Plumbing") != "match"
    assert names.match("Žarko Građevina d.o.o.", "Zarko Gradevina doo") == "match"
    assert names.match("14 Harbor Lane LLC", "16 Harbor Lane LLC") != "match"
    assert names.match("Smith Brothers Plumbing North", "Smith Brothers Plumbing South") != "match"
    assert names.match("水道工事", "水道工事") == "match"
    assert names.match("Copperleaf Plumbng Co.", "Copperleaf Plumbing Co.") == "match"  # a typo is still a match


# ------------------------------------------------------------------- what Buildium holds
class FakeApi:
    def __init__(self, rows):
        self.rows = rows

    def work_orders(self):
        return self.rows


def order(**changes):
    return dict({"Id": 900, "Title": "Gutter repair", "VendorId": 101, "PropertyId": 301, "BillAmount": 400,
                 "StartDate": "2026-11-20", "DueDate": "2026-11-20", "Status": "New"}, **changes)


def test_a_work_order_without_a_vendor_does_not_stop_the_audit(paths):
    adapter = BuildiumAdapter(FakeApi([order(VendorId=None), order(Id=901, PropertyId=None), order(Id=902)]),
                              paths.exports)
    jobs = adapter.work_orders()
    assert [(j.order_id, j.vendor_id) for j in jobs] == [("W-900", ""), ("W-902", "V-101")]
    assert any("W-901" in n for n in adapter.notes)


def test_an_unassigned_job_is_held_and_can_be_given_to_anyone(paths):
    base, state = open_desk(paths)
    job = dict(base["jobs"][-1], id="W-900", vendor_id="", done=False, start="2026-11-20", end="2026-11-20", value=400)
    base["jobs"].append(job)
    verdict = desk.decide(base, state, CTX, job)
    assert verdict["state"] == "held"
    assert [desk.gap_text(g) for g in verdict["gaps"]] == ["No vendor is assigned"]
    desk.apply(base, state, CTX, MANAGER, "reassign", {"job_id": "W-900", "vendor_id": "V-101"})
    assert desk.decisions(base, state, CTX)["W-900"]["state"] == "clear"
    state["assigned"].clear()
    assert "V-101" in desk.alternatives(base, state, CTX, job)
    assert not [s for s in desk.plan(base, state, CTX)["steps"] if s["id"] == "W-900"]
    desk.pack_files(base, desk.pack_model(base, state, CTX, job["property_id"]))
    desk.sync(base, state, CTX)


def test_odd_unit_counts_are_read(tmp_path, paths):
    exports = tmp_path / "exports"
    shutil.copytree(paths.exports, exports)
    path = exports / "property_list.csv"
    rows = path.read_text(encoding="utf-8-sig").splitlines()
    path.write_text("\n".join([rows[0], rows[1].rsplit(",", 1)[0] + ",12 units"] + rows[2:]), encoding="utf-8")
    owners = BuildiumAdapter(BuildiumApiClient(paths.api), str(exports)).owners()
    assert 12 in [p.units for o in owners for p in o.properties]


def test_a_vendor_changed_in_buildium_takes_the_release_back(paths):
    base, state = open_desk(paths)
    desk.apply(base, state, CTX, MANAGER, "release", {"job_ids": ["W-512"]})
    changed = copy.deepcopy(base)
    desk.by_id(changed["jobs"], "W-512")["vendor_id"] = "V-106"
    desk.sync(changed, state, CTX)
    assert "W-512" not in state["released"]
    assert state["log"][-1]["event"] == "recalled" or any(
        e["event"] == "recalled" and e["entity_id"] == "W-512" for e in state["log"])


def test_the_next_lapse_is_proposed_again(paths):
    """A hold entered in Buildium, lifted, and needed again a year later."""
    base, state = open_desk(paths)
    hold = next(r for r in state["queue"] if r["idem_key"].startswith("V-103|dispatch_hold|yes"))
    vendor = desk.by_id(base["vendors"], "V-103")
    desk.apply(base, state, CTX, MANAGER, "approve", {"ids": [hold["id"]]})
    vendor["hold_in_buildium"] = True
    desk.sync(base, state, CTX)
    assert hold["status"] == "verified"
    vendor["hold_in_buildium"] = False  # lifted by hand, still without cover
    desk.sync(base, state, at("2027-11-20"))
    again = [r for r in state["queue"] if r["entity_id"] == "V-103" and r["subject"] == "Do not dispatch: yes"]
    assert [r["status"] for r in again] == ["verified", "pending"]


def test_a_skipped_change_stays_skipped_until_the_facts_change(paths):
    base, state = open_desk(paths)
    vendor = desk.by_id(base["vendors"], "V-103")
    hold = next(r for r in state["queue"] if r["idem_key"].startswith("V-103|dispatch_hold|yes"))
    desk.apply(base, state, CTX, MANAGER, "skip", {"ids": [hold["id"]]})
    desk.sync(base, state, at("2026-11-14"))
    rows = [r for r in state["queue"] if r["subject"] == hold["subject"] and r["entity_id"] == "V-103"]
    assert [r["status"] for r in rows] == ["rejected"]
    vendor["hold_in_buildium"] = True
    desk.sync(base, state, at("2026-11-15"))
    vendor["hold_in_buildium"] = False
    desk.sync(base, state, at("2027-11-20"))
    rows = [r for r in state["queue"] if r["subject"] == hold["subject"] and r["entity_id"] == "V-103"]
    assert [r["status"] for r in rows] == ["rejected", "pending"]


# --------------------------------------------------------------------------- messages
def test_a_shared_mail_provider_says_nothing_about_the_sender(paths):
    base, state = open_desk(paths)
    desk.by_id(base["vendors"], "V-104")["email"] = "greenway@gmail.com"
    msg = {"id": "M-900", "from": "someone.else@gmail.com", "subject": "Hello", "text": "",
           "received": "2026-11-13T08:00:00Z"}
    found = desk.match_reply(base, state, CTX, msg)
    assert found["entity_id"] is None and found["level"] == "none"


def test_an_evening_message_shows_the_same_evening(paths):
    """At 7 pm in Texas it is already tomorrow in the timestamps."""
    base, state = open_desk(paths)
    base["inbox"].append({"id": "M-900", "from": "a@b.example", "subject": "Hi", "text": "",
                          "received": "2026-11-14T00:30:00Z"})
    evening = {"today": "2026-11-13", "now": "2026-11-14T01:00:00Z"}
    assert "M-900" in [m["id"] for m in desk.open_replies(base, state, evening)]
    assert "M-900" not in [m["id"] for m in desk.open_replies(base, state, CTX)]


def test_a_document_check_cannot_be_skipped_out_of_sight(paths):
    base, state = open_desk(paths)
    task = next(r for r in state["queue"] if r["kind"] == "review_task" and r["status"] == "pending")
    with pytest.raises(desk.Refused, match="Review the document"):
        desk.apply(base, state, CTX, MANAGER, "skip", {"ids": [task["id"]]})


# ---------------------------------------------------------------------------- the server
def test_a_viewer_cannot_send_by_moving_the_date(web):  # noqa: F811
    dana, kim = web.login("dana"), web.login("kim")
    ids = [r["id"] for r in web.store.items("pending") if r["channel"] == "email"]
    assert web.do(dana, "approve", {"ids": ids}).status == 200
    assert web.do(kim, "advance", {"days": 1}).status == 403
    assert web.do(dana, "advance", {"days": 99}).status == 400
    assert not web.store.items("sent")[9:] and {r["status"] for r in web.store.items() if r["id"] in ids} == {"approved"}


def test_a_new_role_reaches_an_open_page(web):  # noqa: F811
    alex = web.login("alex")
    tag = web.ask("GET", "/api/state", who=alex).getheader("ETag")
    with web.store.tx():
        web.store.conn.execute("UPDATE users SET role='viewer' WHERE email='alex@desk.example.com'")
    r = web.ask("GET", "/api/state", who=alex, If_None_Match=tag)
    assert r.status == 200 and json.loads(r.data)["user"]["role"] == "viewer"


def test_an_open_page_hears_that_an_override_ended(web, monkeypatch):  # noqa: F811
    dana = web.login("dana")
    r = web.do(dana, "override", {"job_id": "W-504", "codes": ["waiver"], "reason": "emergency", "hours": 1,
                                  "note": "Main line is backing up into unit 2"})
    assert r.status == 200, r.data
    tag = web.ask("GET", "/api/state", who=dana).getheader("ETag")
    assert web.ask("GET", "/api/state", who=dana, If_None_Match=tag).status == 304
    real = Store.context
    monkeypatch.setattr(Store, "context", lambda self, state: dict(real(self, state), now="2026-11-14T23:59:59Z"))
    assert web.ask("GET", "/api/state", who=dana, If_None_Match=tag).status == 200


def test_the_whole_log_can_be_exported(web):  # noqa: F811
    alex, kim = web.login("alex"), web.login("kim")
    for n in range(500):
        web.store.log("test", "uploaded", "V-101", "=file %d" % n)
    r = web.ask("GET", "/api/activity.csv", who=alex)
    assert r.status == 200 and r.getheader("Content-Type").startswith("text/csv")
    lines = r.data.decode("utf-8").splitlines()
    assert sum('"uploaded"' in x for x in lines) == 500 and "\"'=file 0\"" in r.data.decode("utf-8")
    assert web.ask("GET", "/api/activity.csv").status == 401
    assert web.ask("GET", "/api/activity.csv", who=kim).status == 200  # a viewer reads the same log on the page


def copy_of(paths, tmp_path):
    data = tmp_path / "data"
    shutil.copytree(paths.data, data)
    return Paths(data=str(data), config=paths.config, out=str(tmp_path / "out2"))


def test_a_file_name_that_looks_like_a_tax_number_still_opens(paths, tmp_path):
    mine = copy_of(paths, tmp_path)
    folder = os.path.join(mine.data, "docs", "V-101")
    original = next(f for f in sorted(os.listdir(folder)) if f.startswith("coi"))
    os.rename(os.path.join(folder, original), os.path.join(folder, "12-3456789.pdf"))
    store = Store(mine.db)
    run_audit(mine, store, as_of=AS_OF)
    doc = next(d for d in store.desk()["base"]["docs"] if d["file"].endswith("6789.pdf"))
    assert "3456789" not in doc["file"]
    assert pack.read_original(mine, doc).startswith(b"%PDF-")


def test_a_file_changed_on_disk_is_a_clear_message(paths, tmp_path):
    mine = copy_of(paths, tmp_path)
    store = Store(mine.db)
    run_audit(mine, store, as_of=AS_OF)
    doc = next(d for d in store.desk()["base"]["docs"] if d["entity_id"] == "V-101" and d["doc_type"] == "coi")
    path = os.path.join(mine.data, doc["path"])
    with open(path, "ab") as fh:
        fh.write(b"\n% edited")
    with pytest.raises(desk.Refused, match="changed since it was read"):
        pack.read_original(mine, doc)
    os.remove(path)
    with pytest.raises(desk.Refused, match="no longer there"):
        pack.read_original(mine, doc)


def test_an_audit_does_not_turn_the_date_back(paths):
    """The date moved while an audit was still reading documents."""
    store = Store(paths.db)
    run_audit(paths, store, as_of=AS_OF)
    saved = store.desk()
    store.command(MANAGER, "advance", {"days": 7})
    store.save_audit(saved["base"], saved["state"]["rulesets"], "2026-11-13", True, started="2026-11-13")
    assert store.desk()["state"]["clock"] == "2026-11-20"
    run_audit(paths, store, as_of=date(2026, 11, 13))  # asked for by name, so it is honoured
    assert store.desk()["state"]["clock"] == "2026-11-13"
