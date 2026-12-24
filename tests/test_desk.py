"""What the desk decides: rules, cover over time, the dispatch gate, chasing, replies, what-if."""
import copy

import pytest

from conftest import open_desk
from pmcompliance import desk

CTX = {"today": "2026-11-13", "now": "2026-11-13T10:00:00Z"}
MANAGER = {"name": "Dana Whitfield", "role": "manager"}
COORD = {"name": "Alex Moreno", "role": "coordinator"}
FULL = {"name_ok": True, "effective": "2026-01-01", "expiry": "2026-12-31", "gl_occurrence": 1000000,
        "gl_aggregate": 2000000, "auto": 1000000, "umbrella": None, "workers_comp": True,
        "additional_insured": True, "waiver": True}


@pytest.fixture
def opened(paths):
    return open_desk(paths)


def cert(n=1, **values):
    return {"id": "D%d" % n, "doc_type": "coi", "file": "c.pdf", "values": dict(FULL, **values),
            "doubts": [], "raw": {}, "review": None}


def codes(gaps):
    return [g["code"] for g in gaps]


def need(**kw):
    return {k: {"value": v, "rule": "r"} for k, v in kw.items()}


def do(opened, name, payload, user=MANAGER, ctx=CTX):
    return desk.apply(opened[0], opened[1], dict(ctx), user, name, payload)


def job(opened, job_id):
    base, state = opened
    return desk.job_view(base, state, desk.by_id(base["jobs"], job_id))


def decision(opened, job_id, ctx=CTX):
    return desk.decide(opened[0], opened[1], ctx, job(opened, job_id))


# ---- rules
def test_requirements_add_up_and_the_strictest_wins(opened):
    base, state = opened
    rs = state["rulesets"][-1]
    hoa = next(p for p in base["properties"] if p["hoa"])
    plain = next(p for p in base["properties"] if not p["hoa"])
    small = desk.resolve(rs, "cleaning", plain, 500)
    assert "waiver" not in small and "license" not in small and small["gl_occurrence"]["value"] == 1000000
    assert desk.resolve(rs, "cleaning", hoa, 500)["waiver"]["rule"] == "hoa"
    assert desk.resolve(rs, "plumbing", plain, 9999).get("umbrella") is None
    assert desk.resolve(rs, "plumbing", plain, 10000)["umbrella"]["value"] == 1000000
    stricter = dict(rs, rules=rs["rules"] + [{"id": "x", "label": "x", "when": {},
                                              "require": {"gl_occurrence": 3000000}}])
    assert desk.resolve(stricter, "cleaning", plain, 0)["gl_occurrence"] == {"value": 3000000, "rule": "x"}


def test_a_job_is_judged_by_the_rules_in_force_when_it_starts(opened):
    _base, state = opened
    assert desk.ruleset_for(state, "2026-08-31")["version"] == 1
    assert desk.ruleset_for(state, "2026-09-01")["version"] == 2


# ---- cover over time
def test_cover_must_hold_on_every_day_of_the_job():
    n = need(gl_occurrence=1000000)
    first, second = cert(1), cert(2, effective="2027-01-01", expiry="2027-12-31")
    late = cert(3, effective="2027-01-02", expiry="2027-12-31")
    assert desk.gaps_between([first, second], n, "2026-12-20", "2027-01-10", True) == []
    assert codes(desk.gaps_between([first, late], n, "2026-12-20", "2027-01-10", True)) == ["coi_lapses"]
    assert codes(desk.gaps_between([first], n, "2027-01-01", "2027-01-01", True)) == ["coi_expired"]
    assert codes(desk.gaps_between([late], n, "2026-12-20", "2026-12-20", True)) == ["coi_later"]
    assert codes(desk.gaps_between([], n, "2026-12-20", "2026-12-20", True)) == ["coi_missing"]


def test_a_weaker_renewal_counts_against_the_part_of_the_job_it_covers():
    n = need(gl_occurrence=1000000)
    weak = cert(2, effective="2027-01-01", expiry="2027-12-31", gl_occurrence=500000)
    assert codes(desk.gaps_between([cert(1), weak], n, "2026-12-20", "2027-01-10", True)) == ["gl_occurrence"]
    assert desk.gaps_between([cert(1), weak], n, "2026-12-01", "2026-12-20", True) == []


def test_umbrella_tops_up_limits_only_with_what_is_left_of_it():
    n = need(gl_occurrence=2000000, umbrella=1000000)
    low = cert(gl_occurrence=1000000, umbrella=1500000)
    assert codes(desk.gaps_between([low], n, "2026-05-01", "2026-05-01", True)) == ["gl_occurrence"]
    high = cert(gl_occurrence=1000000, umbrella=2000000)
    assert desk.gaps_between([high], n, "2026-05-01", "2026-05-01", True) == []
    assert codes(desk.gaps_between([high], n, "2026-05-01", "2026-05-01", False)) == ["gl_occurrence"]


def test_days_without_cover_and_the_jobs_done_in_them(opened):
    base, state = opened
    found = {v["id"]: desk.lapses(base, state, v["id"], CTX["today"]) for v in base["vendors"]}
    assert [(x["days"], x["open"]) for x in found["V-101"]] == [(15, False)]
    assert found["V-103"][-1]["open"] and found["V-103"][-1]["from"] == "2026-11-01"
    assert found["V-102"] == []


# ---- the gate
def test_only_clear_jobs_are_released(opened):
    out = do(opened, "release", {"job_ids": ["W-511", "W-501"]}, COORD)
    assert out == {"released": ["W-511"], "refused": ["W-501"]}
    assert opened[1]["released"]["W-511"]["rules"] == 2
    with pytest.raises(desk.Refused):
        do(opened, "release", {"job_ids": ["W-501"]})


def override(opened, job_id="W-504", **kw):
    p = {"job_id": job_id, "codes": codes(decision(opened, job_id)["gaps"]), "reason": "emergency",
         "hours": 24, "note": "Main line is backing up into unit 2"}
    return do(opened, "override", dict(p, **kw))


def test_an_override_is_for_a_manager_with_a_reason_and_an_end(opened):
    with pytest.raises(desk.Refused) as no:
        desk.apply(opened[0], copy.deepcopy(opened[1]), CTX, COORD, "override", {})
    assert no.value.code == "forbidden"
    for bad in ({"hours": 73}, {"hours": 0}, {"note": "urgent"}, {"reason": "because"}, {"codes": []}):
        with pytest.raises(desk.Refused):
            override(opened, **bad)
    override(opened)
    assert decision(opened, "W-504")["state"] == "override"
    late = {"today": "2026-11-14", "now": "2026-11-14T10:00:00Z"}
    assert decision(opened, "W-504", late)["state"] == "held"
    assert decision(opened, "W-504", late)["past_override"]["why"] == "expired"


def test_an_override_does_not_stretch_to_a_new_gap_or_vendor(opened):
    override(opened)
    opened[1]["overrides"][0]["codes"] = ["auto"]
    assert decision(opened, "W-504")["past_override"]["why"] == "new_gap"
    opened[1]["overrides"][0]["codes"] = ["waiver"]
    opened[1]["overrides"][0]["vendor_id"] = "V-102"
    assert decision(opened, "W-504")["state"] == "held"


def test_no_certificate_at_all_cannot_be_overridden(opened):
    base, _state = opened
    base["docs"] = [d for d in base["docs"] if not (d["entity_id"] == "V-107" and d["doc_type"] == "coi")]
    assert "coi_missing" in codes(decision(opened, "W-504")["gaps"])
    with pytest.raises(desk.Refused, match="cannot be overridden"):
        override(opened)


def test_reassigning_offers_only_vendors_that_are_clear(opened):
    base, state = opened
    assert desk.alternatives(base, state, CTX, job(opened, "W-507")) == ["V-101"]
    do(opened, "reassign", {"job_id": "W-507", "vendor_id": "V-101"})
    assert decision(opened, "W-507")["state"] == "clear"
    with pytest.raises(desk.Refused, match="trade"):
        do(opened, "reassign", {"job_id": "W-507", "vendor_id": "V-104"})


# ---- replies
def match(opened, message_id):
    base, state = opened
    return desk.match_reply(base, state, CTX, desk.by_id(base["inbox"], message_id))


def test_replies_are_matched_to_the_request_they_answer(opened):
    found = match(opened, "M-301")
    assert (found["entity_id"], found["level"], found["warnings"]) == ("V-103", "high", [])
    assert match(opened, "M-302")["entity_id"] == "V-104"
    assert "sender_not_on_file" in match(opened, "M-302")["warnings"]


def test_tax_details_from_an_unknown_sender_need_a_phone_call(opened):
    found = match(opened, "M-303")
    assert found["level"] == "low" and "verify_by_phone" in found["warnings"]
    with pytest.raises(desk.Refused, match="Call the number on file"):
        do(opened, "file_reply", {"message_id": "M-303", "entity_id": "V-107"})
    do(opened, "file_reply", {"message_id": "M-303", "entity_id": "V-107", "phone_verified": True})


def test_filing_a_renewal_clears_the_jobs_it_covers(opened):
    base, state = opened
    before = desk.preview(base, state, CTX, {"replies": {"M-301": {"status": "filed", "entity_id": "V-103"}}})
    do(opened, "file_reply", {"message_id": "M-301", "entity_id": "V-103"})
    assert before["clears"] and all(decision(opened, j)["state"] == "clear" for j in before["clears"])


def test_a_document_in_the_inbox_changes_nothing_until_it_is_filed(opened):
    base, state = opened
    assert all(not d["id"] == x["id"] for v in base["vendors"] for x in desk.docs_of(base, state, v["id"])
               for d in base["docs"] if d["message_id"])


# ---- chase
def test_chase_goes_step_by_step_and_ends_with_a_person(paths):
    from pmcompliance.demo import DEMO_AS_OF, play
    from pmcompliance.store import Store
    store = Store(paths.db)
    play(paths, store, DEMO_AS_OF)
    saved = store.desk()
    base, state = saved["base"], saved["state"]
    kinds = []
    for _ in range(12):
        now = {"today": state["clock"], "now": state["clock"] + "T10:00:00Z"}
        rows = [r for r in state["queue"] if r["entity_id"] == "V-106" and r["status"] == "pending"
                and r["payload"].get("request")]
        assert len(rows) <= 1
        if rows:
            kinds.append(rows[0]["kind"])
            desk.apply(base, state, now, MANAGER, "approve", {"ids": [rows[0]["id"]]})
        desk.apply(base, state, now, MANAGER, "advance", {"days": 1})
    assert kinds == ["document_request", "escalation"]


def test_no_reminder_goes_out_while_an_answer_is_unread(opened):
    base, state = opened
    assert set(desk.awaiting_answer(base, state, CTX)) >= {"V-102", "V-103", "V-104"}
    waiting = {r["entity_id"] for r in state["queue"] if r["payload"].get("request")}
    assert not waiting & {"V-102", "V-103", "V-104"}


def test_an_approved_message_goes_back_when_what_it_asks_for_changes(opened):
    _base, state = opened
    row = next(r for r in state["queue"] if r["entity_id"] == "V-106" and r["payload"].get("request"))
    do(opened, "approve", {"ids": [row["id"]]})
    assert row["status"] == "approved"
    rules = copy.deepcopy(state["rulesets"][-1]["rules"])
    rules[0]["require"]["gl_occurrence"] = 5000000
    do(opened, "publish_rules", {"base_version": 2, "rules": rules, "effective_from": "2026-11-13",
                                 "note": "New limit"})
    assert row["status"] == "pending" and "$5M" in row["body"]


# ---- rules what-if
def test_impact_says_what_publishing_then_does(opened):
    base, state = opened
    rules = copy.deepcopy(state["rulesets"][-1]["rules"])
    rules[0]["require"]["gl_occurrence"] = 2000000
    r = desk.rules_impact(base, state, CTX, rules, True, "2026-11-13")
    held_before = {j for j, d in desk.decisions(base, state, CTX).items() if d["state"] == "held"}
    do(opened, "publish_rules", {"base_version": 2, "rules": rules, "effective_from": "2026-11-13",
                                 "note": "Broker advice"})
    held = {j for j, d in desk.decisions(base, state, CTX).items() if d["state"] == "held"}
    assert held - held_before == set(r["newly_held"]) and r["newly_held"]
    with pytest.raises(desk.Refused, match="in the meantime"):
        do(opened, "publish_rules", {"base_version": 2, "rules": rules, "effective_from": "2026-11-20",
                                     "note": "Second try"})


# ---- review
def test_a_review_needs_a_matching_name_and_real_dates(opened):
    scan = next(d for d in opened[0]["docs"] if d["file"] == "scan_0042.pdf")
    p = {"doc_id": scan["id"], "doc_type": "coi", "values": dict(FULL, expiry="2027-03-31")}
    for bad in ({"name_ok": False}, {"expiry": None}, {"expiry": "2027-02-30"}, {"effective": "2028-01-01"},
                {"gl_occurrence": -5}, {"gl_occurrence": 1.5}):
        with pytest.raises(desk.Refused):
            do(opened, "review_doc", dict(p, values=dict(p["values"], **bad)))
    do(opened, "review_doc", p, COORD)
    with pytest.raises(desk.Refused, match="already reviewed"):
        do(opened, "review_doc", p)
