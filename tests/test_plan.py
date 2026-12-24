"""Clear the week: the plan that gets held jobs moving, and what it never does by itself."""
import copy

import pytest

from conftest import open_desk
from pmcompliance import desk
from test_server import web  # noqa: F401

COORD = {"name": "Alex Moreno", "role": "coordinator"}
VIEWER = {"name": "Kim Park", "role": "viewer"}
CTX = {"today": "2026-11-13", "now": "2026-11-13T10:00:00Z"}


@pytest.fixture
def opened(paths):
    return open_desk(paths)


def test_the_plan_does_what_it_says(opened):
    base, state = opened
    plan = desk.plan(base, state, CTX)
    assert {s["kind"] for s in plan["steps"]} == {"file", "assign"}
    assert len(plan["after"]) < len(plan["before"])
    cleared = [j for s in plan["steps"] for j in s["clears"]]
    assert sorted(cleared + plan["after"]) == sorted(plan["before"]) and len(set(cleared)) == len(cleared)
    result = desk.apply(base, state, CTX, COORD, "clear_week", {"steps": plan["steps"]})
    assert result["held"] == plan["after"]
    held = [j for j, d in desk.decisions(base, state, CTX).items() if d["state"] == "held"]
    assert held == plan["after"]
    assert not state["overrides"] and not state["released"] and not state["docs"]
    assert desk.plan(base, state, CTX)["steps"] == []


def test_every_job_left_says_what_it_waits_for(opened):
    base, state = opened
    plan = desk.plan(base, state, CTX)
    assert [x["job_id"] for x in plan["left"]] == plan["after"]
    for x in plan["left"]:
        assert x["next"] in ("check", "read", "wait") and bool(x["ref"]) == (x["next"] != "wait")


def test_bank_details_from_an_unknown_sender_are_never_in_the_plan(opened):
    base, state = opened
    assert "M-303" not in [s["id"] for s in desk.plan(base, state, CTX)["steps"]]
    with pytest.raises(desk.Refused):
        desk.apply(base, state, CTX, COORD, "clear_week",
                   {"steps": [{"kind": "file", "id": "M-303", "entity_id": "V-107"}]})


def test_a_vendor_already_out_that_day_is_the_last_choice(opened):
    """Two plumbers are cleared; the one with nothing booked gets the job."""
    base, state = opened
    step = next(s for s in desk.plan(base, state, CTX)["steps"] if s["kind"] == "assign")
    job = desk.by_id(base["jobs"], step["id"])
    twin = dict(desk.by_id(base["vendors"], step["entity_id"]), id="V-100", name="Second Crew LLC", ref="CD-V100")
    base["vendors"].insert(0, twin)
    base["docs"] += [dict(d, id=d["id"] + "x", entity_id="V-100", names=dict(d["names"], **{"V-100": "match"}))
                     for d in base["docs"] if d["entity_id"] == step["entity_id"]]
    base["jobs"].append(dict(job, id="W-999", vendor_id=step["entity_id"]))
    again = next(s for s in desk.plan(base, state, CTX)["steps"] if s["id"] == step["id"])
    assert (again["entity_id"], again["busy"]) == ("V-100", 0)


def test_a_plan_that_went_stale_changes_nothing(web):  # noqa: F811
    dana, alex, kim = web.login("dana"), web.login("alex"), web.login("kim")
    saved = web.store.desk()
    ctx = web.store.context(saved["state"])
    steps = desk.plan(saved["base"], saved["state"], ctx)["steps"]
    assert web.do(kim, "clear_week", {"steps": steps}).status == 403
    move = next(s for s in steps if s["kind"] == "assign")
    assert web.do(alex, "reassign", {"job_id": move["id"], "vendor_id": move["entity_id"]}).status == 200
    before = web.store.desk()["state"]
    r = web.do(dana, "clear_week", {"steps": steps})
    assert r.status == 409 and b"changed in the meantime" in r.data
    after = web.store.desk()["state"]
    assert after["replies"] == before["replies"] and after["assigned"] == before["assigned"]


@pytest.mark.parametrize("steps", [None, [], {}, ["file"], [{"kind": "override", "id": "W-504"}],
                                   [{"kind": "assign", "id": [], "entity_id": {}}],
                                   [{"kind": "file", "id": "M-301", "entity_id": "V-101"}]])
def test_a_made_up_step_is_refused(opened, steps):
    base, state = opened
    kept = copy.deepcopy(base)
    with pytest.raises(desk.Refused):
        desk.apply(base, state, CTX, COORD, "clear_week", {"steps": steps})
    assert base == kept


def test_steps_repeated_in_one_request_are_refused(opened):
    base, state = opened
    steps = desk.plan(base, state, CTX)["steps"]
    with pytest.raises(desk.Refused, match="meantime"):
        desk.apply(base, state, CTX, COORD, "clear_week", {"steps": steps[:1] * 2})


def test_the_plan_on_the_command_line(paths, capsys):
    from pmcompliance import cli
    open_desk(paths)
    assert cli.main(["--db", paths.db, "plan"]) == 0
    out = capsys.readouterr().out
    assert "file   M-301 Northgate" in out and "on hold: 9 now, 4 after" in out
