"""The browser engine (web/engine.js) gives the same answer as desk.py after every command."""
import copy
import json
import os
import random
import shutil
import subprocess

import pytest

from conftest import AS_OF, ROOT, open_desk
from pmcompliance import desk, pii

MANAGER = {"name": "Dana Whitfield", "role": "manager"}
COORD = {"name": "Alex Moreno", "role": "coordinator"}
VIEWER = {"name": "Kim Park", "role": "viewer"}
COI = {"name_ok": True, "effective": "2026-04-01", "expiry": "2027-03-31", "gl_occurrence": 1000000,
       "gl_aggregate": 2000000, "auto": 1000000, "umbrella": None, "workers_comp": True,
       "additional_insured": True, "waiver": False}
MASKS = ["TIN (EIN): 00-0000123", "SSN 000 00 0456", "Acct #000000004321", "call (000) 555-0101",
         "Tax ID number: 00 0000123", "routing 000000017, account no. 1234 5678 90", "CGL-00-1001"]
CELLS = ["=1+1", "-5", "@x", "+a", "plain", 'say "hi"', None, True, False, 12, "\tx"]


def stricter(state):
    rules = copy.deepcopy(state["rulesets"][-1]["rules"])
    rules[0]["require"]["gl_occurrence"] = 2000000
    return rules


def run_python(base, state, steps):
    out = []
    for s in steps:
        ctx = {"today": state["clock"], "now": state["clock"] + s.get("now", "T10:00:00Z")}
        trial = copy.deepcopy(state)
        r = {}
        try:
            r["result"] = desk.apply(base, trial, ctx, s["user"], s["name"], s["payload"])
            state = trial
        except desk.Refused as exc:
            r["refused"] = [exc.code, str(exc)]
        r["state"] = copy.deepcopy(state)
        out.append(r)
    return out, state


def python_views(base, state, impacts):
    ctx = {"today": state["clock"], "now": state["clock"] + "T10:00:00Z"}
    everyone = base["vendors"] + base["owners"]
    matches = [desk.match_reply(base, state, ctx, m) for m in base["inbox"]]
    return {
        "vendors": [desk.vendor_view(base, state, ctx, v) for v in base["vendors"]],
        "lapses": [desk.lapses(base, state, v["id"], ctx["today"]) for v in base["vendors"]],
        "owners": [desk.owner_view(base, state, ctx, o) for o in base["owners"]],
        "decisions": desk.decisions(base, state, ctx),
        "alternatives": [desk.alternatives(base, state, ctx, j)
                         for j in desk.open_jobs(base, state, ctx["today"])],
        "matches": matches,
        "sequences": [[[q, desk.sequence(base, state, ctx, q)]
                       for q in desk.requests_for(base, state, ctx, w["id"])] for w in everyone],
        "packs": [desk.pack_files(base, desk.pack_model(base, state, ctx, p["id"]))
                  for p in base["properties"]],
        "impacts": [desk.rules_impact(base, state, ctx, i["rules"], i["tops_up"], i["from"])
                    for i in impacts],
        "previews": [desk.preview(base, state, ctx, {"replies": {m["id"]: {
            "status": "filed", "entity_id": f["entity_id"]}}}) for m, f in zip(base["inbox"], matches)],
        "plan": desk.plan(base, state, ctx),
        "tried": desk.try_plan(base, state, ctx, desk.plan(base, state, ctx)["steps"][1:]),
        "masks": [pii.mask(t) for t in MASKS], "cells": [desk.csv_cell(c) for c in CELLS],
        "money": [desk.money(n) for n in (None, 0, 950, 500000, 1000000, 1500000, 1250000, 14200)],
    }


def compare(base, state, steps):
    node = shutil.which("node")
    if not node:
        if os.environ.get("CI"):
            raise AssertionError("node is required in CI")
        pytest.skip("node is not installed")
    impacts = [{"rules": stricter(state), "tops_up": t, "from": "2026-11-13"} for t in (True, False)]
    done = subprocess.run([node, os.path.join(ROOT, "tests", "parity.js")], capture_output=True, check=True,
                          text=True, input=json.dumps({
                              "base": base, "state": state, "steps": steps, "impacts": impacts,
                              "masks": MASKS, "cells": CELLS,
                              "money": [None, 0, 950, 500000, 1000000, 1500000, 1250000, 14200]}))
    theirs = json.loads(done.stdout)
    ours, final = run_python(base, state, steps)
    for n, (a, b) in enumerate(zip(ours, theirs["steps"])):
        assert json.loads(json.dumps(a)) == b, "step %d: %s" % (n, steps[n])
    views = json.loads(json.dumps(python_views(base, final, impacts)))
    for key in views:
        assert views[key] == theirs["views"][key], key
    return ours


def test_a_working_week(paths):
    base, state = open_desk(paths)
    scan = next(d for d in base["docs"] if d["file"] == "scan_0042.pdf")
    licence = next(d for d in base["docs"] if d["file"] == "scan_licence.pdf")
    sparkle = next(d for d in base["docs"] if d["entity_id"] == "V-105" and d["doc_type"] == "coi")
    steps = [
        ("file_reply", {"message_id": "M-301", "entity_id": "V-103"}),
        ("file_reply", {"message_id": "M-301", "entity_id": "V-103"}),
        ("file_reply", {"message_id": "M-303", "entity_id": "V-107"}),
        ("file_reply", {"message_id": "M-303", "entity_id": "V-107", "phone_verified": True}),
        ("file_reply", {"message_id": "M-302", "entity_id": "V-104"}),
        ("dismiss_reply", {"message_id": "M-305"}), ("reopen_reply", {"message_id": "M-305"}),
        ("snooze", {"entity_id": "V-102", "until": "2026-11-24"}),
        ("file_reply", {"message_id": "M-306", "entity_id": "V-108"}),
        ("review_doc", {"doc_id": licence["id"], "doc_type": "trade_license", "values": {
            "name_ok": True, "effective": "2025-08-31", "expiry": "2027-08-31"}}),
        ("review_doc", {"doc_id": scan["id"], "doc_type": "coi", "values": COI}),
        ("reject_doc", {"doc_id": sparkle["id"], "reason": "Another company is insured"}),
        ("reopen_doc", {"doc_id": sparkle["id"]}),
        ("reject_doc", {"doc_id": sparkle["id"], "reason": "Another company is insured"}),
        ("reassign", {"job_id": "W-507", "vendor_id": "V-101"}),
        ("override", {"job_id": "W-504", "codes": ["waiver"], "reason": "emergency", "hours": 24,
                      "note": "Main line is backing up into unit 2"}),
        ("release", {"job_ids": ["W-501", "W-504", "W-506", "W-508", "W-511"]}),
        ("recall", {"job_id": "W-511"}),
        ("approve", {"ids": [r["id"] for r in state["queue"]
                             if r["status"] == "pending" and r["channel"] == "email"]}),
        ("publish_rules", {"base_version": 2, "rules": stricter(state), "effective_from": "2026-11-15",
                           "note": "Higher limit"}),
        ("advance", {"days": 1}), ("advance", {"days": 3}), ("advance", {"days": 7}),
        ("advance", {"days": 21}),
    ]
    ours = compare(base, state, [{"user": MANAGER, "name": n, "payload": p} for n, p in steps])
    refused = [steps[i][0] for i, r in enumerate(ours) if "refused" in r]
    assert refused == ["file_reply", "file_reply"]  # handled twice, and bank details without a call


def _random_step(rng, base, state):
    """Mostly plausible commands on things that exist now, with some that must be refused."""
    ctx = {"today": state["clock"], "now": state["clock"] + "T10:00:00Z"}

    def pick(likely, anything):
        likely = list(likely)
        return rng.choice(likely) if likely and rng.random() < 0.8 else rng.choice(anything)
    jobs = [j["id"] for j in base["jobs"]]
    people = [w["id"] for w in base["vendors"] + base["owners"]]
    messages = [m["id"] for m in base["inbox"]]
    docs = [d["id"] for d in base["docs"]]
    now = desk.decisions(base, state, ctx)
    held = [j for j in now if now[j]["state"] == "held"]
    fine = [j for j in now if now[j]["state"] != "held" and j not in state["released"]]
    name = rng.choice(sorted(desk.COMMANDS) + ["approve", "approve", "advance", "advance", "override"])
    p = {}
    if name in ("review_doc", "reject_doc", "reopen_doc"):
        d = desk.by_id(base["docs"], pick(state["docs"] if name == "reopen_doc" else
                                          [x["id"] for x in base["docs"] if x["doubts"]], docs))
        p = {"doc_id": d["id"], "doc_type": d["doc_type"], "reason": "not legible", "values": {
            f: rng.choice([True] * 9 + [False] if k == "flag" else
                          ["2026-01-01", "2026-11-20", None] if f == "effective" else
                          ["2027-02-28", "2026-12-02", "2026-11-30", "2026-02-30"] if k == "date" else
                          [None, 500000, 1000000, 2000000, 1000000, 2000000, -1])
            for f, k in desk.FIELDS.get(d["doc_type"], {}).items()}}
    elif name in ("file_reply", "dismiss_reply", "reopen_reply"):
        m = desk.by_id(base["inbox"], pick(state["replies"] if name == "reopen_reply" else
                                           [x for x in messages if x not in state["replies"]], messages))
        p = {"message_id": m["id"], "phone_verified": rng.random() < 0.7,
             "entity_id": pick([desk.match_reply(base, state, ctx, m)["entity_id"]], people + ["X", None])}
    elif name == "release":
        p = {"job_ids": [pick(fine, jobs), rng.choice(jobs)]}
    elif name == "recall":
        p = {"job_id": pick(state["released"], jobs)}
    elif name == "reassign":
        job = desk.job_view(base, state, desk.by_id(base["jobs"], pick(held, jobs)))
        p = {"job_id": job["id"], "vendor_id": pick(desk.alternatives(base, state, ctx, job), people)}
    elif name == "override":
        job = pick(held, jobs)
        p = {"job_id": job, "codes": [g["code"] for g in now[job]["gaps"]] if job in now else [],
             "reason": pick(["emergency", "low_risk"], ["x", None]), "hours": pick([1, 14, 24, 72], [0, 73, 1.5]),
             "note": pick(["a long enough reason, TIN: 000000123"], ["short"])}
    elif name == "revoke_override":
        p = {"override_id": pick([o["id"] for o in state["overrides"]], ["OV-9"])}
    elif name in ("approve", "skip", "reopen_draft"):
        want = ("approved", "rejected") if name == "reopen_draft" else ("pending",)
        ids = [r["id"] for r in state["queue"] if r["status"] in want and r["kind"] != "review_task"]
        p = {"ids": ids if name == "approve" and ids and rng.random() < 0.6 else [pick(ids, [1, 2, 3, 999])]}
        if len(p["ids"]) == 1 and rng.random() < 0.3:
            p["body"] = "Edited text for this one message, SSN 000 00 0456"
    elif name == "snooze":
        p = {"entity_id": rng.choice(people),
             "until": pick([None, desk.add_days(state["clock"], 5)], ["2027-06-01", "soon"])}
    elif name == "publish_rules":
        p = {"base_version": pick([state["rulesets"][-1]["version"]], [1]), "rules": stricter(state),
             "effective_from": pick([state["clock"], desk.add_days(state["clock"], 9)], ["2020-01-01"]),
             "umbrella_tops_up": rng.random() < 0.5, "note": "Reviewed with the broker"}
    elif name == "clear_week":
        steps = desk.plan(base, state, ctx)["steps"]
        p = {"steps": pick([steps, steps[:1], steps[1:]], [[], [{"kind": "file", "id": "M-303", "entity_id": "V-107"}],
                                                          [{"kind": "assign", "id": "W-511", "entity_id": "V-101"}]])}
    elif name == "advance":
        p = {"days": pick([1, 3, 4], [0, 61])}
    return {"user": rng.choice([MANAGER] * 6 + [COORD, VIEWER]), "name": name, "payload": p,
            "now": rng.choice(["T10:00:00Z", "T00:00:00Z", "T23:30:00Z"])}


def test_random_certificates_and_jobs(paths):
    """Cover that starts, ends, overlaps and misses by a day, against random jobs."""
    base, state = open_desk(paths)
    rng = random.Random(5)
    template = next(d for d in base["docs"] if d["entity_id"] == "V-101" and d["doc_type"] == "coi")
    docs = []
    for v in base["vendors"]:
        start = desk.add_days("2026-06-01", rng.randint(0, 90))
        for n in range(rng.randint(1, 4)):
            end = desk.add_days(start, rng.randint(60, 200))
            values = dict(template["values"], effective=start, expiry=end,
                          gl_occurrence=rng.choice([500000, 1000000, 2000000]),
                          umbrella=rng.choice([None, 1000000, 3000000]), waiver=rng.random() < 0.6)
            docs.append(dict(template, id="D%s%d" % (v["id"], n), entity_id=v["id"], values=values,
                             names={v["id"]: "match"}))
            start = desk.add_days(end, rng.choice([-20, 0, 1, 2, 2, 2, 9]))
    jobs = []
    for n in range(250):
        start = desk.add_days("2026-10-20", rng.randint(0, 200))
        jobs.append({"id": "W-%d" % n, "title": "Job", "vendor_id": rng.choice(base["vendors"])["id"],
                     "property_id": rng.choice(base["properties"])["id"],
                     "value": rng.choice([400, 9999, 10000, 30000]), "start": start,
                     "end": desk.add_days(start, rng.randint(0, 40)), "done": rng.random() < 0.2})
    compare(dict(base, docs=[d for d in base["docs"] if d["doc_type"] != "coi"] + docs, jobs=jobs), state,
            [{"user": MANAGER, "name": "advance", "payload": {"days": 9}}])


@pytest.mark.parametrize("seed", range(8))
def test_random_commands(paths, seed):
    base, state = open_desk(paths)
    rng = random.Random(seed)
    steps, now = [], state
    for _ in range(80):
        step = _random_step(rng, base, now)
        steps.append(step)
        _out, now = run_python(base, now, [step])
    ours = compare(base, state, steps)
    assert sum("refused" not in r for r in ours) >= 25
    for r in ours:  # whatever people do, these hold
        s = r["state"]
        assert len({q["idem_key"] for q in s["queue"]}) == len(s["queue"])
        assert all(q["decided_by"] for q in s["queue"] if q["status"] in ("approved", "sent"))
        assert "000000123" not in json.dumps(s)
