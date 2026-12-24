"""The desk engine: which vendor may work on which job, and what happens next.

Everything here is a pure function of three JSON values:
  base   what was read: vendors, owners, properties, work orders, document facts, messages
  state  what people decided: reviews, filed replies, overrides, releases, rules, drafts
  ctx    {"today": "YYYY-MM-DD", "now": "YYYY-MM-DDTHH:MM:SSZ"}

`apply` changes `state` through one named command; `sync` brings the drafts in step with the
current gaps. web/engine.js is a port of this file for the browser, and
tests/test_parity.py runs the same scenario through both and compares the state after every
command. Change them together.
"""
from __future__ import annotations

import re
from datetime import date, timedelta
from typing import Any, Callable, Dict, List, Optional, Tuple

from . import pii

MONEY = ("gl_occurrence", "gl_aggregate", "auto", "umbrella")
FLAGS = ("workers_comp", "additional_insured", "waiver", "license", "w9")
KEYS = MONEY + FLAGS
LABEL = {
    "gl_occurrence": "General liability, each occurrence", "gl_aggregate": "General liability, aggregate",
    "auto": "Automobile liability", "umbrella": "Umbrella liability",
    "workers_comp": "Workers compensation", "additional_insured": "Additional insured",
    "waiver": "Waiver of subrogation", "license": "Trade licence", "w9": "W-9",
}
DOC_LABEL = {
    "coi": "Certificate of insurance", "w9": "W-9", "trade_license": "Trade licence",
    "landlord_insurance": "Landlord insurance", "management_agreement": "Management agreement",
    "direct_deposit": "Direct deposit form", "hoa_rules": "HOA rules", "unknown": "Unrecognised file",
}
# Values a person confirms per document type, and their kind.
FIELDS: Dict[str, Dict[str, str]] = {
    "coi": {"name_ok": "flag", "effective": "date", "expiry": "date", "gl_occurrence": "money",
            "gl_aggregate": "money", "auto": "money", "umbrella": "money", "workers_comp": "flag",
            "additional_insured": "flag", "waiver": "flag"},
    "w9": {"name_ok": "flag", "tin": "flag", "signature": "flag"},
    "trade_license": {"name_ok": "flag", "effective": "date", "expiry": "date"},
    "landlord_insurance": {"name_ok": "flag", "effective": "date", "expiry": "date"},
    "management_agreement": {"name_ok": "flag", "signature": "flag"},
    "direct_deposit": {"name_ok": "flag", "signature": "flag"},
    "hoa_rules": {},
}
ROLES = {"viewer": 0, "coordinator": 1, "manager": 2}
COMMANDS = {
    "review_doc": 1, "reject_doc": 1, "reopen_doc": 1, "file_reply": 1, "dismiss_reply": 1,
    "reopen_reply": 1, "release": 1, "recall": 1, "reassign": 1, "approve": 1, "skip": 1,
    "reopen_draft": 1, "snooze": 1, "override": 2, "revoke_override": 2, "publish_rules": 2,
    "advance": 1, "clear_week": 1,
}
# Anyone can have an address here, so sharing one says nothing about who wrote.
SHARED_MAIL = ("gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
               "yahoo.com", "aol.com", "icloud.com", "me.com", "proton.me", "protonmail.com",
               "comcast.net", "att.net", "verizon.net", "sbcglobal.net", "gmx.com", "mail.com")
SENSITIVE = ("w9", "direct_deposit")  # tax and bank details: where payment fraud starts


class Refused(Exception):
    """A command that may not run. `code` is forbidden, invalid or conflict."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


# ------------------------------------------------------------------- small helpers
def add_days(iso: str, n: int) -> str:
    return (date.fromisoformat(iso) + timedelta(days=n)).isoformat()


def days_between(a: str, b: str) -> int:
    return (date.fromisoformat(b) - date.fromisoformat(a)).days


def money(n: Optional[int]) -> str:
    if not n:
        return "none"
    if n % 1000000 == 0:
        return "$%dM" % (n // 1000000)
    if n % 100000 == 0 and n > 1000000:
        return "$%d.%dM" % (n // 1000000, n % 1000000 // 100000)
    if n % 1000 == 0 and n < 1000000:
        return "$%dK" % (n // 1000)
    return "$" + format(n, ",")


def nice_date(iso: str) -> str:
    d = date.fromisoformat(iso)
    return "%s %d, %d" % ("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()[d.month - 1],
                          d.day, d.year)


def new_state(rulesets: List[dict], clock: Optional[str] = None) -> dict:
    return {"clock": clock, "rulesets": rulesets, "docs": {}, "replies": {}, "overrides": [],
            "released": {}, "assigned": {}, "snoozed": {}, "seen": {}, "queue": [], "log": []}


def by_id(rows: List[dict], key: str) -> Optional[dict]:
    for r in rows:
        if r["id"] == key:
            return r
    return None


def name_of(base: dict, entity_id: str) -> str:
    who = entity(base, entity_id)
    return who["name"] if who else entity_id


def entity(base: dict, entity_id: str) -> Optional[dict]:
    return by_id(base["vendors"], entity_id) or by_id(base["owners"], entity_id)


# --------------------------------------------------------------------------- rules
def ruleset_for(state: dict, day: str) -> dict:
    """The version in effect on `day`: a job keeps the rules of its start date."""
    current = state["rulesets"][0]
    for r in state["rulesets"]:
        if r["effective_from"] <= day and r["version"] >= current["version"]:
            current = r
    return current


def resolve(ruleset: dict, trade: str, prop: Optional[dict], value: int) -> Dict[str, dict]:
    """The strictest requirement per item, with the rule that set it."""
    need: Dict[str, dict] = {}
    for rule in ruleset["rules"]:
        when = rule["when"]
        if when.get("trades") and trade not in when["trades"]:
            continue
        if when.get("property_types") and (prop is None or prop["type"] not in when["property_types"]):
            continue
        if when.get("hoa") and (prop is None or not prop["hoa"]):
            continue
        if when.get("min_value") and value < when["min_value"]:
            continue
        for k in KEYS:
            v = rule["require"].get(k)
            if v and (k not in need or (k in MONEY and v > need[k]["value"])):
                need[k] = {"value": v, "rule": rule["id"]}
    return need


def merge_needs(needs: List[Dict[str, dict]]) -> Dict[str, dict]:
    out: Dict[str, dict] = {}
    for need in needs:
        for k in KEYS:
            if k in need and (k not in out or (k in MONEY and need[k]["value"] > out[k]["value"])):
                out[k] = need[k]
    return out


# ----------------------------------------------------------------------- documents
def docs_of(base: dict, state: dict, entity_id: str) -> List[dict]:
    """Documents that count for an entity: on file or filed from a reply, minus rejected ones,
    with a person's corrections applied."""
    out = []
    for d in base["docs"]:
        owner = d["entity_id"]
        if d["message_id"]:
            reply = state["replies"].get(d["message_id"])
            owner = reply["entity_id"] if reply and reply["status"] == "filed" else None
        if owner != entity_id:
            continue
        seen = effective_doc(d, state, entity_id)
        if seen["review"] != "rejected":
            out.append(seen)
    return out


def effective_doc(d: dict, state: dict, entity_id: Optional[str]) -> dict:
    rv = state["docs"].get(d["id"])
    values = dict(d["values"])
    doubts = [dict(x) for x in d["doubts"]]
    doc_type = d["doc_type"]
    if rv and rv["status"] == "confirmed":
        doc_type = rv["doc_type"]
        values.update(rv["values"])
        doubts = []
    elif doc_type != "unknown" and "name_ok" in FIELDS.get(doc_type, {}) and entity_id:
        verdict = d["names"].get(entity_id, "mismatch")
        values["name_ok"] = verdict == "match"
        if verdict != "match" and "name_ok" in d["raw"]:
            doubts = [x for x in doubts if x["field"] != "name_ok"]
            doubts.append({"field": "name_ok", "why": "close" if verdict == "review" else "different"})
    return {"id": d["id"], "doc_type": doc_type, "file": d["file"], "values": values,
            "doubts": doubts, "entity_id": entity_id, "raw": d["raw"],
            "review": rv["status"] if rv else None}


def _uncovered(docs: List[dict], start: str, end: str,
               judge: Callable[[dict], list]) -> Tuple[List[dict], Optional[str]]:
    """Walk the days from start to end, each covered by the best document in force.
    Returns the documents used and the first day nothing covers."""
    used: List[dict] = []
    day = start
    while day <= end:
        live = [d for d in docs if d["values"].get("expiry")
                and (d["values"].get("effective") or "") <= day <= d["values"]["expiry"]]
        if not live:
            return used, day
        fewest = min(len(judge(d)) for d in live)
        live = [d for d in live if len(judge(d)) == fewest]
        latest = max(d["values"]["expiry"] for d in live)
        best = min((d for d in live if d["values"]["expiry"] == latest), key=lambda d: d["id"])
        used.append(best)
        day = add_days(latest, 1)
    return used, None


def _gap(code: str, doc_type: str, have: Any = None, need: Any = None, rule: Optional[str] = None,
         doc: Optional[dict] = None, hold: bool = True, fields: Optional[List[str]] = None) -> dict:
    return {"code": code, "doc_type": doc_type, "have": have, "need": need, "rule": rule,
            "doc_id": doc["id"] if doc else None, "hold": hold, "fields": fields or []}


def _doubt_gap(doc: dict, hold: bool = True) -> List[dict]:
    if not doc["doubts"]:
        return []
    return [_gap("unconfirmed", doc["doc_type"], doc=doc, hold=hold,
                 fields=[x["field"] for x in doc["doubts"]])]


def content_gaps(doc: dict, need: Dict[str, dict], tops_up: bool) -> List[dict]:
    """What a certificate in force still lacks against the requirement."""
    v = doc["values"]
    out = _doubt_gap(doc)
    spare = max(0, (v.get("umbrella") or 0) - (need["umbrella"]["value"] if "umbrella" in need else 0)) \
        if tops_up else 0
    for k in MONEY:
        if k in need:
            have = v.get(k) or 0
            if have + (0 if k == "umbrella" else spare) < need[k]["value"]:
                out.append(_gap(k, "coi", have, need[k]["value"], need[k]["rule"], doc))
    for k in ("workers_comp", "additional_insured", "waiver"):
        if k in need and not v.get(k):
            out.append(_gap(k, "coi", None, None, need[k]["rule"], doc))
    return out


def _term_gaps(prefix: str, doc_type: str, docs: List[dict], start: str, end: str,
               rule: Optional[str], judge: Callable[[dict], list]) -> List[dict]:
    if not docs:
        return [_gap(prefix + "_missing", doc_type, rule=rule)]
    used, day = _uncovered(docs, start, end, judge)
    out: List[dict] = []
    codes = set()
    for d in used:
        for g in judge(d):
            if g["code"] not in codes:
                codes.add(g["code"])
                out.append(g)
    if day is None:
        return out
    dated = [d for d in docs if d["values"].get("expiry")]
    before = [d for d in dated if d["values"]["expiry"] < day]
    if day > start:
        out.append(_gap(prefix + "_lapses", doc_type, max(d["values"]["expiry"] for d in before), end,
                        rule))
    elif before:
        latest = max(d["values"]["expiry"] for d in before)
        doc = min((d for d in before if d["values"]["expiry"] == latest), key=lambda d: d["id"])
        out += [_gap(prefix + "_expired", doc_type, latest, start, rule, doc)] + _doubt_gap(doc)
    elif dated:
        out.append(_gap(prefix + "_later", doc_type,
                        min(d["values"].get("effective") or "" for d in dated), start, rule))
    else:
        out += _doubt_gap(docs[0]) or [_gap(prefix + "_missing", doc_type, rule=rule)]
    return out


def gaps_between(docs: List[dict], need: Dict[str, dict], start: str, end: str,
                 tops_up: bool) -> List[dict]:
    """Every reason these documents do not meet `need` on every day from start to end."""
    out: List[dict] = []
    if any(k in need for k in KEYS if k not in ("license", "w9")):
        out += _term_gaps("coi", "coi", [d for d in docs if d["doc_type"] == "coi"], start, end, None,
                          lambda d: content_gaps(d, need, tops_up))
    if "license" in need:
        out += _term_gaps("license", "trade_license",
                          [d for d in docs if d["doc_type"] == "trade_license"], start, end,
                          need["license"]["rule"], _doubt_gap)
    if "w9" in need:  # holds payment, not the visit
        forms = [d for d in docs if d["doc_type"] == "w9"]
        if not forms:
            out.append(_gap("w9_missing", "w9", rule=need["w9"]["rule"], hold=False))
        elif not any(_w9_ok(d) for d in forms):
            d = forms[0]
            out += _doubt_gap(d, hold=False) or [_gap("w9_incomplete", "w9", rule=need["w9"]["rule"],
                                                      doc=d, hold=False)]
    return out


def _w9_ok(d: dict) -> bool:
    return not d["doubts"] and bool(d["values"].get("signature")) and bool(d["values"].get("tin"))


# ---------------------------------------------------------------------------- jobs
def job_view(base: dict, state: dict, job: dict) -> dict:
    """The job with its current vendor, after any reassignment."""
    out = dict(job)
    out["vendor_id"] = state["assigned"].get(job["id"], job["vendor_id"])
    return out


def open_jobs(base: dict, state: dict, today: str) -> List[dict]:
    return [job_view(base, state, j) for j in base["jobs"] if not j["done"] and j["end"] >= today]


def decide(base: dict, state: dict, ctx: dict, job: dict, ruleset: Optional[dict] = None,
           vendor_id: Optional[str] = None) -> dict:
    """May this vendor do this job on its dates? Returns clear, override or held, with reasons."""
    rs = ruleset or ruleset_for(state, job["start"])
    vid = vendor_id or job["vendor_id"]
    vendor = by_id(base["vendors"], vid)
    prop = by_id(base["properties"], job["property_id"])
    if vendor is None:
        gaps = [_gap("vendor_unknown", "unknown", have=vid or None)]
        return {"state": "held", "gaps": gaps, "warnings": [], "need": {}, "rules": rs["version"],
                "override": None, "past_override": None}
    need = resolve(rs, vendor["trade"], prop, job["value"])
    found = gaps_between(docs_of(base, state, vid), need, job["start"], job["end"],
                         rs["umbrella_tops_up"])
    gaps = [g for g in found if g["hold"]]
    active, past = None, None
    for o in state["overrides"]:
        if o["job_id"] != job["id"] or o["vendor_id"] != vid or o["revoked_at"]:
            continue
        if o["expires_at"] <= ctx["now"]:
            past = {"id": o["id"], "why": "expired"}
        elif any(g["code"] not in o["codes"] for g in gaps):
            past = {"id": o["id"], "why": "new_gap"}
        else:
            active = o["id"]
    st = "clear" if not gaps else "override" if active else "held"
    return {"state": st, "gaps": gaps, "warnings": [g for g in found if not g["hold"]], "need": need,
            "rules": rs["version"], "override": active if gaps else None,
            "past_override": past if st == "held" else None}


def alternatives(base: dict, state: dict, ctx: dict, job: dict) -> List[str]:
    """Other vendors of the same trade that are clear for this job as it stands."""
    current = by_id(base["vendors"], job["vendor_id"])  # none: the trade is not known, so offer every trade
    return [v["id"] for v in base["vendors"]
            if (current is None or (v["trade"] == current["trade"] and v["id"] != current["id"]))
            and decide(base, state, ctx, job, vendor_id=v["id"])["state"] == "clear"]


# ------------------------------------------------------------------------- vendors
def vendor_view(base: dict, state: dict, ctx: dict, vendor: dict) -> dict:
    today = ctx["today"]
    rs = ruleset_for(state, today)
    docs = docs_of(base, state, vendor["id"])
    standing = resolve(rs, vendor["trade"], None, 0)
    gaps = gaps_between(docs, standing, today, today, rs["umbrella_tops_up"])
    jobs = [j for j in open_jobs(base, state, today) if j["vendor_id"] == vendor["id"]]
    booked = merge_needs([standing] + [decide(base, state, ctx, j)["need"] for j in jobs])
    full = gaps_between(docs, booked, today, today, rs["umbrella_tops_up"])
    codes = [g["code"] for g in gaps]
    until = covered_until(docs, "coi", today)
    if "coi_missing" in codes or ("coi_expired" in codes and "unconfirmed" not in codes):
        status = "paused"
    elif any(g["code"] != "unconfirmed" for g in full):
        status = "gaps"
    elif full:
        status = "review"
    elif until and days_between(today, until) <= base["window_days"]:
        status = "expiring"
    else:
        status = "ok"
    return {"id": vendor["id"], "status": status, "gaps": gaps, "need": booked, "booked_gaps": full,
            "jobs": [j["id"] for j in jobs], "covered_until": until}


def covered_until(docs: List[dict], doc_type: str, today: str) -> Optional[str]:
    """Last day of unbroken cover from today, following renewals; None if not covered today."""
    mine = [d for d in docs if d["doc_type"] == doc_type]
    day, last = today, None
    while True:
        live = [d["values"]["expiry"] for d in mine if d["values"].get("expiry")
                and (d["values"].get("effective") or "") <= day <= d["values"]["expiry"]]
        if not live:
            return last
        last = max(live)
        day = add_days(last, 1)


def lapses(base: dict, state: dict, vendor_id: str, today: str) -> List[dict]:
    """Days between certificates with no cover, and the jobs that fell on them."""
    terms = sorted((d["values"]["effective"], d["values"]["expiry"])
                   for d in docs_of(base, state, vendor_id)
                   if d["doc_type"] == "coi" and d["values"].get("effective") and d["values"].get("expiry"))
    if not terms:
        return []
    out = []
    end = terms[0][1]
    for eff, exp in terms[1:] + [(add_days(today, 1), "")]:
        if eff > add_days(end, 1) and end < today:
            first, last = add_days(end, 1), add_days(eff, -1)
            hit = [j["id"] for j in base["jobs"] if job_view(base, state, j)["vendor_id"] == vendor_id
                   and j["start"] <= last and j["end"] >= first and (j["done"] or j["start"] <= today)]
            out.append({"from": first, "to": last, "days": days_between(first, last) + 1, "jobs": hit,
                        "open": exp == ""})
        end = max(end, exp)
    return out


# -------------------------------------------------------------------------- owners
def owner_view(base: dict, state: dict, ctx: dict, owner: dict) -> dict:
    today = ctx["today"]
    docs = docs_of(base, state, owner["id"])
    items = []
    for t in owner["needed"]:
        mine = [d for d in docs if d["doc_type"] == t]
        if t == "landlord_insurance":
            gaps = _term_gaps(t, t, mine, today, today, None, _doubt_gap)
        elif not mine:
            gaps = [_gap(t + "_missing", t)]
        else:
            d = mine[-1]
            gaps = _doubt_gap(d)
            if not gaps and "signature" in FIELDS[t] and not d["values"].get("signature"):
                gaps = [_gap(t + "_unsigned", t, doc=d)]
        until = covered_until(docs, t, today) if t == "landlord_insurance" else None
        items.append({"doc_type": t, "gaps": gaps, "covered_until": until,
                      "doc_id": mine[-1]["id"] if mine else None})
    gaps = [g for i in items for g in i["gaps"]]
    soon = any(i["covered_until"] and days_between(today, i["covered_until"]) <= base["window_days"]
               for i in items)
    status = "gaps" if any(g["code"] != "unconfirmed" for g in gaps) else "review" if gaps \
        else "expiring" if soon else "ok"
    return {"id": owner["id"], "status": status, "items": items, "gaps": gaps}


# --------------------------------------------------------------------------- chase
def ask_text(g: dict) -> str:
    code = g["code"]
    if code in MONEY:
        return "%s of at least %s (the certificate shows %s)" % (LABEL[code], money(g["need"]),
                                                                 money(g["have"]))
    if code == "workers_comp":
        return "Workers compensation cover shown on the certificate"
    if code == "additional_insured":
        return "{company} named as additional insured"
    if code == "waiver":
        return "Waiver of subrogation in favor of {company}"
    name = DOC_LABEL[g["doc_type"]]
    if code.endswith("_missing"):
        return name
    if code.endswith("_expired"):
        return "%s renewal (the one on file ended %s)" % (name, nice_date(g["have"]))
    if code.endswith("_lapses"):
        return "%s renewal (cover ends %s, before a booked job is finished)" % (name, nice_date(g["have"]))
    if code.endswith("_later"):
        return "%s in force now (the one on file starts later)" % name
    if code.endswith("_unsigned") or code == "w9_incomplete":
        return "%s, completed and signed" % name
    return name


def gap_text(g: dict) -> str:
    """The gap in a few words, for tables and the audit pack."""
    code, name = g["code"], DOC_LABEL.get(g["doc_type"], "")
    if code in MONEY:
        return "%s %s, needs %s" % (LABEL[code], money(g["have"]), money(g["need"]))
    if code in ("workers_comp", "additional_insured", "waiver"):
        return "%s missing" % LABEL[code]
    if code == "unconfirmed":
        return "%s needs review" % name
    if code == "vendor_unknown":
        return "Vendor is not active in Buildium" if g["have"] else "No vendor is assigned"
    if code.endswith("_missing"):
        return "%s missing" % name
    if code.endswith("_expired"):
        return "%s expired %s" % (name, nice_date(g["have"]))
    if code.endswith("_lapses"):
        return "%s ends %s, during the job" % (name, nice_date(g["have"]))
    if code.endswith("_later"):
        return "%s starts %s" % (name, nice_date(g["have"])) if g["have"] else "%s has no start date" % name
    if code.endswith("_unsigned"):
        return "%s not signed" % name
    return "%s incomplete" % name


def requests_for(base: dict, state: dict, ctx: dict, entity_id: str) -> List[dict]:
    """The open request of an entity, if any: things to fix (with any renewal coming up in the
    same message), or only a renewal."""
    today = ctx["today"]
    vendor = by_id(base["vendors"], entity_id)
    who = vendor or by_id(base["owners"], entity_id)
    docs = docs_of(base, state, entity_id)
    held: List[str] = []
    found: List[dict] = []
    if vendor:
        view = vendor_view(base, state, ctx, vendor)
        found = list(view["gaps"])
        for j in open_jobs(base, state, today):
            if j["vendor_id"] != entity_id:
                continue
            d = decide(base, state, ctx, j)
            found += d["gaps"]
            if d["state"] == "held":
                held.append(j["id"])
        renewable = [("coi", "coi"), ("trade_license", "license")] if "license" in view["need"] \
            else [("coi", "coi")]
    else:
        found = owner_view(base, state, ctx, who)["gaps"]
        renewable = [("landlord_insurance", "landlord_insurance")]
    out = []
    renewals = []
    for doc_type, prefix in renewable:
        until = covered_until(docs, doc_type, today)
        if until and days_between(today, until) <= base["window_days"]:
            renewals.append({"doc_type": doc_type, "until": until})
            found = [g for g in found if g["code"] != prefix + "_lapses"]
    asks: Dict[str, dict] = {}
    for g in found:
        if g["code"] == "unconfirmed" or g["code"] == "vendor_unknown":
            continue  # a person here settles that first
        old = asks.get(g["code"])
        if old is None or (g["code"] in MONEY and g["need"] > old["need"]):
            asks[g["code"]] = g
    lines = [ask_text(asks[c]).replace("{company}", base["company"]) for c in asks]
    lines += ["%s renewal (current one ends %s)" % (DOC_LABEL[r["doc_type"]], nice_date(r["until"]))
              for r in renewals]
    if asks:
        since = state["seen"].get(entity_id, today)
        out.append({"id": "%s|fix|%s" % (entity_id, since), "kind": "fix", "anchor": since,
                    "asks": lines, "held": held})
    elif renewals:
        first = min(r["until"] for r in renewals)
        out.append({"id": "%s|renewal|%s" % (entity_id, first), "kind": "renewal", "anchor": first,
                    "asks": lines, "held": held})
    return out


def sequence(base: dict, state: dict, ctx: dict, request: dict) -> dict:
    """The steps of a request with their dates, what already happened, and what is due today.

    Steps go out one at a time and in order: a reminder never refers to a message nobody sent."""
    policy = base["policy"]["chase"]
    offsets = policy[request["kind"]]
    rows = {r["payload"]["step"]: r for r in state["queue"]
            if r["payload"].get("request") == request["id"] and r["status"] != "closed"}
    sent = [r["decided_at"][:10] for r in rows.values() if r["status"] in ("approved", "sending", "sent")]
    decided = [n for n, r in rows.items() if r["status"] != "pending"]
    entity_id = request["id"].split("|")[0]
    snoozed = state["snoozed"].get(entity_id)
    earliest = add_days(max(sent), policy["min_gap_days"]) if sent else ""
    if snoozed and snoozed > earliest:
        earliest = snoozed
    steps, due = [], None
    done_to = max(decided) if decided else -1
    for n, off in enumerate(offsets):
        on = add_days(request["anchor"], off)
        if n > done_to:
            if earliest > on:
                on = earliest
            if on < ctx["today"]:
                on = ctx["today"]
            earliest = add_days(on, policy["min_gap_days"])
        steps.append({"step": n, "on": on, "status": rows[n]["status"] if n in rows else "planned"})
        if n == done_to + 1 and on == ctx["today"]:
            due = n
    return {"steps": steps, "due": due, "snoozed": snoozed if snoozed and snoozed > ctx["today"] else None}


def _message(base: dict, state: dict, who: dict, request: dict, step: int) -> dict:
    is_vendor = by_id(base["vendors"], who["id"]) is not None
    last = step == len(base["policy"]["chase"][request["kind"]]) - 1
    asks = "\n".join("- " + a for a in request["asks"])
    jobs = [j for j in base["jobs"] if j["id"] in request["held"]]
    lines = "\n".join("- %s, %s, %s" % (j["title"], by_id(base["properties"], j["property_id"])["address"],
                                       nice_date(j["start"])) for j in jobs)
    if last:
        body = "%s has not answered the earlier messages (%s).\n\nStill open:\n%s" % (
            who["name"], who["email"], asks)
        if lines:
            body += "\n\nJobs on hold:\n" + lines
        return {"kind": "escalation", "channel": "internal", "recipient": base["policy"]["escalate_to"],
                "subject": "Call %s about open documents" % who["name"], "body": body}
    if request["kind"] == "renewal":
        opening = "Please send the renewal before the date below, so there is no break in cover."
        subject = "Renewal due %s" % nice_date(request["anchor"])
    elif is_vendor:
        opening = "We need the following to keep your file current."
        subject = "Documents needed for your vendor file"
    else:
        opening = "We need the following to finish setting up management of your property."
        subject = "Documents needed for your owner file"
    if step > 0:
        subject = ("Reminder: " if step == 1 else "Final reminder: ") + subject[0].lower() + subject[1:]
    body = "Hello %s,\n\n%s\n\n%s" % (who["name"], opening, asks)
    if lines:
        body += "\n\nThese jobs are on hold until then:\n" + lines
    body += "\n\nReply to this message with the documents attached.\n\n%s" % base["company"]
    kind = "renewal_reminder" if request["kind"] == "renewal" else \
        "document_request" if is_vendor else "owner_followup"
    return {"kind": kind, "channel": "email", "recipient": who["email"],
            "subject": "%s [%s]" % (subject, who["ref"]), "body": body}


def _changes(base: dict, state: dict, ctx: dict, vendor: dict, view: dict) -> List[dict]:
    """Buildium fields that disagree with the documents."""
    out = []
    paused = view["status"] == "paused"
    if paused and not vendor["hold_in_buildium"]:
        out.append(("dispatch_hold", "no", "yes", "browser", "No certificate is in force"))
    if not paused and vendor["hold_in_buildium"] and not any(g["hold"] for g in view["gaps"]):
        out.append(("dispatch_hold", "yes", "no", "browser", "Documents are valid again"))
    docs = docs_of(base, state, vendor["id"])
    for doc_type, field, current, tier in (
            ("coi", "insurance_expiration", vendor["insurance_expiration"], "api"),
            ("trade_license", "trade_license_expiration", vendor["license_expiration"], "browser")):
        if any(d["doc_type"] == doc_type and d["doubts"] for d in docs):
            continue
        until = covered_until(docs, doc_type, ctx["today"])
        if until and until != current:
            out.append((field, current, until, tier, "The document on file says otherwise"))
    return [{"field": f, "current": c, "new": n, "tier": t, "reason": r} for f, c, n, t, r in out]


CHANGE_LABEL = {"dispatch_hold": "Do not dispatch", "insurance_expiration": "Insurance expiration",
                "trade_license_expiration": "Licence expiration"}


def _change_text(v: Optional[str]) -> str:
    return "empty" if not v else nice_date(v) if _is_date(v) else v


def awaiting_answer(base: dict, state: dict, ctx: dict) -> Dict[str, str]:
    """Entities whose own reply is still unread here. They are not reminded meanwhile."""
    out: Dict[str, str] = {}
    for m in open_replies(base, state, ctx):
        found = match_reply(base, state, ctx, m)
        if found["level"] in ("high", "medium"):
            out.setdefault(found["entity_id"], m["id"])
    return out


def sync(base: dict, state: dict, ctx: dict) -> List[int]:
    """Create the drafts that are due, refresh the ones whose facts changed, close the rest."""
    for j in base["jobs"]:  # released to someone who is no longer on the job
        rel = state["released"].get(j["id"])
        if rel and not j["done"] and rel["vendor_id"] != job_view(base, state, j)["vendor_id"]:
            state["released"].pop(j["id"])
            _log(state, ctx, "desk", "recalled", j["id"],
                 "%s: the vendor was changed in Buildium" % j["title"])
    wanted: Dict[str, dict] = {}
    alive = set()  # requests still open
    replied = awaiting_answer(base, state, ctx)
    for r in state["queue"]:  # an approved message that asks for the wrong things is not sent
        if r["status"] == "approved" and r["payload"].get("request"):
            for req in requests_for(base, state, ctx, r["entity_id"]):
                if req["id"] == r["payload"]["request"] and req["asks"] != r["payload"].get("asks"):
                    r.update(status="pending", decided_by=None, decided_at=None)
                    _log(state, ctx, "desk", "draft_changed", r["entity_id"], "#%d" % r["id"])
    for who in base["vendors"] + base["owners"]:
        eid = who["id"]
        vendor = by_id(base["vendors"], eid)
        reqs = requests_for(base, state, ctx, eid)
        if any(r["kind"] == "fix" for r in reqs):
            state["seen"].setdefault(eid, ctx["today"])
        else:
            state["seen"].pop(eid, None)
        for req in reqs:
            alive.add(req["id"])
            due = sequence(base, state, ctx, req)["due"]
            if due is not None and eid not in replied:
                row = _message(base, state, who, req, due)
                row["payload"] = {"request": req["id"], "step": due, "asks": req["asks"]}
                row["doc_type"] = None
                wanted["%s|%d" % (req["id"], due)] = dict(row, entity=who)
        for d in docs_of(base, state, eid):
            if d["doubts"] or d["doc_type"] == "unknown":
                wanted["%s|%s|needs_review|%s" % (eid, d["doc_type"], d["id"])] = {
                    "kind": "review_task", "channel": "internal", "recipient": "compliance team",
                    "subject": "Review %s for %s" % (DOC_LABEL[d["doc_type"]], who["name"]),
                    "body": "Check: " + (", ".join(x["field"] for x in d["doubts"]) or "document type"),
                    "payload": {"doc_id": d["id"]}, "doc_type": d["doc_type"], "entity": who}
        if vendor:
            for c in _changes(base, state, ctx, vendor, vendor_view(base, state, ctx, vendor)):
                wanted[_change_key(state, "%s|%s|%s" % (eid, c["field"], c["new"]))] = {
                    "kind": "buildium_change", "recipient": "Buildium",
                    "channel": "buildium_api" if c["tier"] == "api" else "browser_step",
                    "subject": "%s: %s" % (CHANGE_LABEL[c["field"]], _change_text(c["new"])),
                    "body": "%s.\nNow: %s\nNew: %s" % (c["reason"], _change_text(c["current"]),
                                                       _change_text(c["new"])),
                    "payload": c, "doc_type": None, "entity": who}
    created: List[int] = []
    rows = {r["idem_key"]: r for r in state["queue"]}
    for r in state["queue"]:
        if r["kind"] == "buildium_change" and r["status"] in ("approved", "sent") \
                and _reads_back(base, r):
            r["status"] = "verified"
            _log(state, ctx, "desk", "change_verified", r["entity_id"], "#%d %s" % (r["id"], r["subject"]))
        if r["kind"] == "buildium_change" and r["status"] == "rejected" and r["idem_key"] not in wanted:
            r["payload"]["over"] = True  # the reason to skip it is gone; the next one is a new question
        if r["status"] not in ("pending", "approved") or r["idem_key"] in wanted:
            continue
        if r["status"] == "approved" and r["payload"].get("request") in alive:
            continue  # approved, and still true
        if r["status"] == "approved" and not r["payload"].get("request"):
            continue
        r["status"] = "closed"
        _log(state, ctx, "desk", "draft_closed", r["entity_id"], "#%d %s" % (r["id"], r["subject"]))
    for key, w in wanted.items():
        who = w["entity"]
        r = rows.get(key)
        subject, body = pii.mask(w["subject"]), pii.mask(w["body"])
        if r is None:
            r = {"id": max([x["id"] for x in state["queue"]] or [0]) + 1, "idem_key": key,
                 "kind": w["kind"], "channel": w["channel"], "entity_id": who["id"],
                 "entity_name": who["name"], "doc_type": w["doc_type"], "recipient": w["recipient"],
                 "subject": subject, "body": body, "payload": dict(w["payload"], source=body),
                 "status": "pending", "created_at": ctx["now"], "decided_by": None,
                 "decided_at": None, "sent_at": None}
            state["queue"].append(r)
            created.append(r["id"])
            _log(state, ctx, "desk", "queued", who["id"], "#%d %s" % (r["id"], r["subject"]))
        elif r["status"] == "closed" or (r["status"] == "pending" and r["payload"].get("source") != body):
            r.update(status="pending", subject=subject, body=body, recipient=w["recipient"],
                     decided_by=None, decided_at=None)
            r["payload"] = dict(w["payload"], source=body)
    return created


def _change_key(state: dict, key: str) -> str:
    """The same change can be needed again, a year after it was entered or skipped."""
    mine = [r for r in state["queue"] if r["idem_key"].split("~")[0] == key]
    if not mine:
        return key
    last = mine[-1]
    settled = last["status"] == "verified" or (last["status"] == "rejected" and last["payload"].get("over"))
    return "%s~%d" % (key, len(mine) + 1) if settled else last["idem_key"]


def _reads_back(base: dict, row: dict) -> bool:
    """The value read from Buildium now equals the one that was approved."""
    v = by_id(base["vendors"], row["entity_id"])
    if v is None:
        return False
    now = {"dispatch_hold": "yes" if v["hold_in_buildium"] else "no",
           "insurance_expiration": v["insurance_expiration"],
           "trade_license_expiration": v["license_expiration"]}
    return now[row["payload"]["field"]] == row["payload"]["new"]


def _log(state: dict, ctx: dict, actor: str, event: str, ref: Optional[str], detail: str) -> None:
    state["log"].append({"ts": ctx["now"], "actor": actor, "event": event, "entity_id": ref,
                         "detail": pii.mask(detail)})


# --------------------------------------------------------------------------- inbox
def _open_types(base: dict, state: dict, ctx: dict, who: dict) -> List[str]:
    vendor = by_id(base["vendors"], who["id"])
    gaps = vendor_view(base, state, ctx, vendor)["booked_gaps"] if vendor \
        else owner_view(base, state, ctx, who)["gaps"]
    return [g["doc_type"] for g in gaps]


def match_reply(base: dict, state: dict, ctx: dict, msg: dict) -> dict:
    """Who a message is from, scored on evidence a person can check."""
    scored = []
    docs = [d for d in base["docs"] if d["message_id"] == msg["id"]]
    sender = msg["from"].lower()
    domain = sender.split("@")[-1]
    for who in base["vendors"] + base["owners"]:
        reasons = []
        score = 0
        if who["ref"] in msg["subject"]:
            score += 50
            reasons.append("reference")
        email = who["email"].lower()
        if sender == email:
            score += 45
            reasons.append("sender")
        elif domain == email.split("@")[-1] and domain not in SHARED_MAIL and by_id(base["vendors"], who["id"]):
            score += 15
            reasons.append("domain")
        verdicts = [d["names"].get(who["id"]) for d in docs]
        if "match" in verdicts:
            score += 25
            reasons.append("name")
        elif "review" in verdicts:
            score += 10
            reasons.append("similar_name")
        if score and any(d["doc_type"] in _open_types(base, state, ctx, who) for d in docs):
            score += 15
            reasons.append("asked_for")
        if score:
            scored.append({"entity_id": who["id"], "score": score, "reasons": reasons})
    scored.sort(key=lambda s: (-s["score"], s["entity_id"]))
    best = scored[0] if scored else None
    clear_lead = best is not None and (len(scored) == 1 or best["score"] - scored[1]["score"] >= 15)
    level = "none" if best is None else "high" if best["score"] >= 65 and clear_lead \
        else "medium" if best["score"] >= 40 and clear_lead else "low"
    warnings = []
    who = entity(base, best["entity_id"]) if best else None
    known = who is not None and sender == who["email"].lower()
    if who and not known:
        warnings.append("sender_not_on_file")
    if not known and any(d["doc_type"] in SENSITIVE for d in docs):
        warnings.append("verify_by_phone")
    for d in docs:
        if any(o["sha256"] == d["sha256"] and o["id"] != d["id"] for o in base["docs"]):
            warnings.append("already_on_file")
            break
    if "verify_by_phone" in warnings and level != "none":
        level = "low"  # a stranger who sends exactly what we want is still a stranger
    return {"entity_id": best["entity_id"] if best else None, "level": level,
            "reasons": best["reasons"] if best else [], "score": best["score"] if best else 0,
            "warnings": warnings, "others": [s["entity_id"] for s in scored[1:4]]}


def open_replies(base: dict, state: dict, ctx: dict) -> List[dict]:
    """Messages nobody handled. Timestamps are in UTC, which is a day ahead on a US evening."""
    upto = max(ctx["today"], ctx["now"][:10])
    return [m for m in base["inbox"] if m["id"] not in state["replies"] and m["received"][:10] <= upto]


# ------------------------------------------------------------------------ what-if
def decisions(base: dict, state: dict, ctx: dict, rulesets: Optional[List[dict]] = None) -> Dict[str, dict]:
    st = dict(state, rulesets=rulesets) if rulesets else state
    return {j["id"]: decide(base, st, ctx, j) for j in open_jobs(base, st, ctx["today"])}


def rules_impact(base: dict, state: dict, ctx: dict, rules: List[dict], tops_up: bool,
                 effective_from: str) -> dict:
    """What changes on the booked jobs and vendor files if these rules were published."""
    version = max(r["version"] for r in state["rulesets"]) + 1
    trial = state["rulesets"] + [{"version": version, "effective_from": effective_from, "rules": rules,
                                  "umbrella_tops_up": tops_up, "by": "", "at": "", "note": ""}]
    after_state = dict(state, rulesets=trial)
    before, after = decisions(base, state, ctx), decisions(base, state, ctx, trial)
    jobs = []
    for jid in before:
        was = [g["code"] for g in before[jid]["gaps"]]
        now = [g["code"] for g in after[jid]["gaps"]]
        if was != now:
            jobs.append({"job_id": jid, "was": before[jid]["state"], "now": after[jid]["state"],
                         "added": [g for g in after[jid]["gaps"] if g["code"] not in was],
                         "removed": [g for g in before[jid]["gaps"] if g["code"] not in now]})
    day_ctx = dict(ctx, today=max(ctx["today"], effective_from))
    vendors = []
    for v in base["vendors"]:
        a = [g["code"] for g in vendor_view(base, state, day_ctx, v)["gaps"]]
        b = vendor_view(base, after_state, day_ctx, v)["gaps"]
        added = [g for g in b if g["code"] not in a]
        removed = [c for c in a if c not in [g["code"] for g in b]]
        if added or removed:
            vendors.append({"vendor_id": v["id"], "added": added, "removed": removed})
    return {"version": version, "jobs": jobs, "vendors": vendors,
            "newly_held": [j["job_id"] for j in jobs if j["was"] != "held" and j["now"] == "held"],
            "newly_clear": [j["job_id"] for j in jobs if j["was"] == "held" and j["now"] != "held"]}


def preview(base: dict, state: dict, ctx: dict, changes: dict) -> dict:
    """What a decision would settle, before it is taken: gaps and jobs, now and after.
    `changes` replaces keys inside state["replies"] or state["docs"]."""
    trial = dict(state)
    for part in changes:
        trial[part] = dict(state[part], **changes[part])
    before, after = decisions(base, state, ctx), decisions(base, trial, ctx)
    return {"clears": [j for j in before if before[j]["state"] == "held" and after[j]["state"] != "held"],
            "holds": [j for j in before if before[j]["state"] != "held" and after[j]["state"] == "held"]}


# --------------------------------------------------------------------- clear the week
def _held(base: dict, state: dict, ctx: dict) -> List[str]:
    found = decisions(base, state, ctx)
    return [j for j in found if found[j]["state"] == "held" and j not in state["released"]]


def _with_step(state: dict, step: dict) -> dict:
    if step["kind"] == "file":
        return dict(state, replies=dict(state["replies"], **{
            step["id"]: {"status": "filed", "entity_id": step["entity_id"]}}))
    return dict(state, assigned=dict(state["assigned"], **{step["id"]: step["entity_id"]}))


def _sure(match: dict) -> bool:
    return match["level"] in ("high", "medium") and "verify_by_phone" not in match["warnings"]


def plan(base: dict, state: dict, ctx: dict) -> dict:
    """The shortest safe way from the jobs on hold to jobs that can go: replies to file first, because
    the vendor stays, then cleared vendors of the same trade. Nothing here checks a document, accepts
    bank details or overrides a rule: those jobs are listed in `left` with what they wait for."""
    before = _held(base, state, ctx)
    value = {j["id"]: j["value"] for j in base["jobs"]}
    trial, held, steps = state, before, []
    waiting = []
    for m in open_replies(base, state, ctx):
        match = match_reply(base, state, ctx, m)
        if _sure(match):
            waiting.append({"kind": "file", "id": m["id"], "entity_id": match["entity_id"]})
    while waiting:
        best = None
        for step in waiting:
            after = _held(base, _with_step(trial, step), ctx)
            clears = [j for j in held if j not in after]
            if clears and not [j for j in after if j not in held]:
                rank = (len(clears), sum(value[j] for j in clears))
                if best is None or rank > best[0]:
                    best = (rank, step, clears, after)
        if best is None:
            break
        waiting = [w for w in waiting if w is not best[1]]
        steps.append(dict(best[1], clears=best[2]))
        trial, held = _with_step(trial, best[1]), best[3]
    jobs = {j["id"]: j for j in open_jobs(base, state, ctx["today"])}
    for jid in sorted(held, key=lambda j: (jobs[j]["start"], j)):
        job = jobs[jid]
        if by_id(base["vendors"], job["vendor_id"]) is None:
            continue  # nobody knows the trade, so a person chooses
        booked = [j for j in open_jobs(base, trial, ctx["today"])
                  if j["id"] != jid and j["start"] <= job["end"] and j["end"] >= job["start"]]
        choice = sorted((sum(j["vendor_id"] == v for j in booked), v)
                        for v in alternatives(base, trial, ctx, job))
        if choice:
            step = {"kind": "assign", "id": jid, "entity_id": choice[0][1], "clears": [jid], "busy": choice[0][0]}
            steps.append(step)
            trial = _with_step(trial, step)
    after = _held(base, trial, ctx)
    left = []
    for jid in after:
        job = jobs[jid]
        gaps = decide(base, trial, ctx, job)["gaps"]
        docs = [g["doc_id"] for g in gaps if g["code"] == "unconfirmed"]
        mail = [m["id"] for m in open_replies(base, trial, ctx)
                if match_reply(base, state, ctx, m)["entity_id"] == job["vendor_id"]]
        kind = "check" if docs else "read" if mail else "wait"
        left.append({"job_id": jid, "next": kind, "ref": (docs or mail or [None])[0]})
    return {"steps": steps, "before": before, "after": after, "left": left}


def try_plan(base: dict, state: dict, ctx: dict, steps: List[dict]) -> List[str]:
    """The jobs still on hold when only these steps are taken."""
    for step in steps:
        state = _with_step(state, step)
    return _held(base, state, ctx)


# ------------------------------------------------------------------------ commands
def _text(p: dict, key: str, most: int, least: int = 0) -> str:
    v = p.get(key, "")
    if not isinstance(v, str) or len(v) > most:
        raise Refused("invalid", "%s is not valid" % key)
    v = pii.mask(v.strip())
    if len(v) < least:
        raise Refused("invalid", "%s needs at least %d characters" % (key, least))
    return v


def _is_date(v: Any) -> bool:
    if not isinstance(v, str) or not re.match(r"\A\d{4}-\d{2}-\d{2}\Z", v):
        return False
    try:
        date.fromisoformat(v)
    except ValueError:
        return False
    return "1990-01-01" <= v <= "2100-01-01"


def _is_int(v: Any, most: int) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= most


def _find(rows: List[dict], key: Any, what: str) -> dict:
    row = by_id(rows, key) if isinstance(key, (str, int)) else None
    if row is None:
        raise Refused("invalid", "Unknown %s" % what)
    return row


def check_rules(base: dict, rules: Any) -> List[dict]:
    """Validate a rule list from outside and return a clean copy."""
    if not isinstance(rules, list) or not 1 <= len(rules) <= 40:
        raise Refused("invalid", "A rule set needs 1 to 40 rules")
    out, ids = [], set()
    for r in rules:
        if not isinstance(r, dict) or not isinstance(r.get("when"), dict) \
                or not isinstance(r.get("require"), dict):
            raise Refused("invalid", "A rule is incomplete")
        rid = r.get("id")
        if not isinstance(rid, str) or not re.match(r"\A[a-z0-9_-]{1,24}\Z", rid) or rid in ids:
            raise Refused("invalid", "Rule ids must be unique")
        ids.add(rid)
        label = _text(r, "label", 60, 2)
        when: Dict[str, Any] = {}
        w = r["when"]
        for key, allowed in (("trades", base["trades"]), ("property_types", base["property_types"])):
            if w.get(key):
                if not isinstance(w[key], list) or any(x not in allowed for x in w[key]):
                    raise Refused("invalid", "%s: unknown value in %s" % (label, key))
                when[key] = sorted(set(w[key]))
        if w.get("hoa"):
            when["hoa"] = True
        if w.get("min_value"):
            if not _is_int(w["min_value"], 100000000):
                raise Refused("invalid", "%s: job value must be a whole amount" % label)
            when["min_value"] = w["min_value"]
        need: Dict[str, Any] = {}
        for k in KEYS:
            v = r["require"].get(k)
            if not v:
                continue
            if k in MONEY and not _is_int(v, 100000000):
                raise Refused("invalid", "%s: %s must be a whole amount" % (label, LABEL[k]))
            need[k] = v if k in MONEY else True
        if not need:
            raise Refused("invalid", "%s requires nothing" % label)
        out.append({"id": rid, "label": label, "when": when, "require": need})
    return out


def apply(base: dict, state: dict, ctx: dict, user: dict, name: str, p: dict) -> dict:
    """Run one command. Raises Refused and leaves `state` for the caller to discard."""
    if not isinstance(name, str) or name not in COMMANDS or not isinstance(p, dict):
        raise Refused("invalid", "Unknown action")
    if ROLES.get(user["role"], 0) < COMMANDS[name]:
        raise Refused("forbidden", "Only a manager can do this" if COMMANDS[name] == 2
                      else "Your role can only view")
    who, now, today = user["name"], ctx["now"], ctx["today"]
    result: dict = {}

    def log(event: str, ref: Optional[str], detail: str) -> None:
        _log(state, ctx, who, event, ref, detail)

    if name in ("review_doc", "reject_doc", "reopen_doc"):
        d = _find(base["docs"], p.get("doc_id"), "document")
        eid = d["entity_id"]
        if d["message_id"]:
            reply = state["replies"].get(d["message_id"])
            eid = reply["entity_id"] if reply and reply["status"] == "filed" else None
        if eid is None:
            raise Refused("invalid", "File the message first")
        if name == "reopen_doc":
            if state["docs"].pop(d["id"], None) is None:
                raise Refused("conflict", "Nothing to undo")
            log("review_undone", eid, d["file"])
        elif d["id"] in state["docs"]:
            raise Refused("conflict", "%s already reviewed this document" % state["docs"][d["id"]]["by"])
        elif name == "reject_doc":
            reason = _text(p, "reason", 300, 3)
            state["docs"][d["id"]] = {"status": "rejected", "reason": reason, "by": who, "at": now}
            log("document_rejected", eid, "%s: %s" % (d["file"], reason))
        else:
            doc_type = p.get("doc_type")
            if not isinstance(doc_type, str) or doc_type not in FIELDS:
                raise Refused("invalid", "Choose the document type")
            values, given = {}, p.get("values")
            if not isinstance(given, dict):
                raise Refused("invalid", "Values are missing")
            for f, kind in FIELDS[doc_type].items():
                v = given.get(f)
                ok = v is None or (_is_date(v) if kind == "date" else _is_int(v, 1000000000)
                                   if kind == "money" else isinstance(v, bool))
                if not ok:
                    raise Refused("invalid", "%s is not valid" % f)
                values[f] = v
            if "expiry" in values and not values["expiry"]:
                raise Refused("invalid", "Enter the expiry date")
            if doc_type in ("coi", "landlord_insurance") and not values["effective"]:
                raise Refused("invalid", "Enter the start date")
            if values.get("effective") and values["effective"] > values["expiry"]:
                raise Refused("invalid", "The policy ends before it starts")
            if "name_ok" in values and not values["name_ok"]:
                raise Refused("invalid", "The name does not match. Ask for a corrected copy instead")
            state["docs"][d["id"]] = {"status": "confirmed", "doc_type": doc_type, "values": values,
                                      "by": who, "at": now}
            changed = [f for f in sorted(values) if f != "name_ok" and values[f] != d["values"].get(f)]
            log("document_confirmed", eid, "%s%s" % (d["file"], "; changed " + ", ".join(changed)
                                                     if changed else ""))

    elif name in ("file_reply", "dismiss_reply", "reopen_reply"):
        m = _find(base["inbox"], p.get("message_id"), "message")
        if name == "reopen_reply":
            old = state["replies"].pop(m["id"], None)
            if old is None:
                raise Refused("conflict", "Nothing to undo")
            for d in base["docs"]:
                if d["message_id"] == m["id"]:
                    state["docs"].pop(d["id"], None)
            log("reply_reopened", old["entity_id"], m["subject"])
        elif m["id"] in state["replies"]:
            raise Refused("conflict", "%s already handled this message" % state["replies"][m["id"]]["by"])
        elif name == "dismiss_reply":
            state["replies"][m["id"]] = {"status": "dismissed", "entity_id": None, "by": who, "at": now}
            log("reply_dismissed", None, "%s from %s" % (m["subject"], m["from"]))
        else:
            target = entity(base, p.get("entity_id") if isinstance(p.get("entity_id"), str) else "")
            if target is None:
                raise Refused("invalid", "Choose who this belongs to")
            trusted = m["from"].lower() == target["email"].lower()
            kinds = [d["doc_type"] for d in base["docs"] if d["message_id"] == m["id"]]
            called = p.get("phone_verified") is True
            if not trusted and any(k in SENSITIVE for k in kinds) and not called:
                raise Refused("invalid", "Call the number on file before accepting tax or bank details "
                                         "from an unknown sender")
            state["replies"][m["id"]] = {"status": "filed", "entity_id": target["id"], "by": who,
                                         "at": now, "phone_verified": called}
            log("reply_filed", target["id"], "%s from %s%s" % (m["subject"], m["from"],
                                                               ", confirmed by phone" if called else ""))

    elif name == "release":
        ids = p.get("job_ids")
        if not isinstance(ids, list) or not ids or len(ids) > 200:
            raise Refused("invalid", "Choose at least one job")
        done, refused = [], []
        for jid in ids:
            job = _find(base["jobs"], jid, "job")
            view = job_view(base, state, job)
            verdict = decide(base, state, ctx, view)
            if job["done"] or job["end"] < today or jid in state["released"] or verdict["state"] == "held":
                refused.append(jid)
                continue
            state["released"][jid] = {"by": who, "at": now, "vendor_id": view["vendor_id"],
                                      "rules": verdict["rules"], "override": verdict["override"]}
            done.append(jid)
            log("released", jid, "%s to %s, rules v%d%s" % (
                job["title"], name_of(base, view["vendor_id"]), verdict["rules"],
                ", under an override" if verdict["override"] else ""))
        if not done:
            raise Refused("conflict", "Nothing was released: every job is on hold or already released")
        result = {"released": done, "refused": refused}

    elif name == "recall":
        job = _find(base["jobs"], p.get("job_id"), "job")
        if state["released"].pop(job["id"], None) is None:
            raise Refused("conflict", "This job is not released")
        log("recalled", job["id"], job["title"])

    elif name == "reassign":
        job = _find(base["jobs"], p.get("job_id"), "job")
        view = job_view(base, state, job)
        target = _find(base["vendors"], p.get("vendor_id"), "vendor")
        current = by_id(base["vendors"], view["vendor_id"])
        if job["done"] or job["id"] in state["released"]:
            raise Refused("conflict", "Recall the job before changing the vendor")
        if current and target["trade"] != current["trade"]:
            raise Refused("invalid", "%s does not do this trade" % target["name"])
        if target["id"] == job["vendor_id"]:
            state["assigned"].pop(job["id"], None)
        else:
            state["assigned"][job["id"]] = target["id"]
        log("reassigned", job["id"], "%s to %s" % (job["title"], target["name"]))

    elif name == "override":
        job = _find(base["jobs"], p.get("job_id"), "job")
        view = job_view(base, state, job)
        policy = base["policy"]["override"]
        verdict = decide(base, state, ctx, view)
        if job["done"] or verdict["state"] != "held":
            raise Refused("conflict", "This job is not on hold")
        codes = [g["code"] for g in verdict["gaps"]]
        shown = p.get("codes") if isinstance(p.get("codes"), list) else []
        if any(not isinstance(c, str) for c in shown) or sorted(codes) != sorted(shown):
            raise Refused("conflict", "The gaps changed. Check them again")
        blocked = [c for c in codes if c in policy["never"] or c == "vendor_unknown"]
        if blocked:
            raise Refused("invalid", "This cannot be overridden: %s" % ", ".join(blocked))
        if not isinstance(p.get("reason"), str) or p["reason"] not in policy["reasons"]:
            raise Refused("invalid", "Choose a reason")
        hours = p.get("hours")
        if not _is_int(hours, policy["max_hours"]) or hours < 1:
            raise Refused("invalid", "An override lasts 1 to %d hours" % policy["max_hours"])
        note = _text(p, "note", 500, policy["min_note"])
        oid = "OV-%d" % (len(state["overrides"]) + 1)
        state["overrides"].append({
            "id": oid, "job_id": job["id"], "vendor_id": view["vendor_id"], "codes": codes,
            "reason": p["reason"], "note": note, "by": who, "at": now,
            "expires_at": _plus_hours(now, hours), "revoked_at": None, "revoked_by": None})
        log("override", job["id"], "%s for %d h: %s. %s" % (oid, hours, ", ".join(codes), note))
        result = {"override": oid}

    elif name == "revoke_override":
        o = _find(state["overrides"], p.get("override_id"), "override")
        if o["revoked_at"] or o["expires_at"] <= now:
            raise Refused("conflict", "This override has already ended")
        o["revoked_at"], o["revoked_by"] = now, who
        log("override_revoked", o["job_id"], o["id"])

    elif name in ("approve", "skip", "reopen_draft"):
        ids = p.get("ids")
        if not isinstance(ids, list) or not ids or len(ids) > 200:
            raise Refused("invalid", "Choose at least one draft")
        for i in ids:
            row = _find(state["queue"], i, "draft")
            wanted = ("approved", "rejected") if name == "reopen_draft" else ("pending",)
            if row["status"] not in wanted:
                raise Refused("conflict", "Draft #%d is already %s" % (row["id"], row["status"]))
            if name != "reopen_draft" and row["kind"] == "review_task":
                raise Refused("invalid", "Review the document instead")
            if name == "reopen_draft":
                row.update(status="pending", decided_by=None, decided_at=None)
            else:
                if name == "approve" and len(ids) == 1 and p.get("body") is not None:
                    row["body"] = _text(p, "body", 5000, 10)
                row.update(status="approved" if name == "approve" else "rejected", decided_by=who,
                           decided_at=now)
            log({"approve": "approved", "skip": "skipped", "reopen_draft": "draft_reopened"}[name],
                row["entity_id"], "#%d %s" % (row["id"], row["subject"]))

    elif name == "snooze":
        target = entity(base, p.get("entity_id") if isinstance(p.get("entity_id"), str) else "")
        until = p.get("until")
        if target is None:
            raise Refused("invalid", "Choose who to pause")
        most = base["policy"]["chase"]["max_snooze_days"]
        if until is None:
            state["snoozed"].pop(target["id"], None)
            log("chase_resumed", target["id"], target["name"])
        elif not _is_date(until) or not 1 <= days_between(today, until) <= most:
            raise Refused("invalid", "Choose a date within %d days" % most)
        else:
            state["snoozed"][target["id"]] = until
            log("chase_paused", target["id"], "until %s" % until)

    elif name == "publish_rules":
        latest = max(r["version"] for r in state["rulesets"])
        if p.get("base_version") != latest:
            raise Refused("conflict", "Version %d was published in the meantime" % latest)
        rules = check_rules(base, p.get("rules"))
        eff = p.get("effective_from")
        if not _is_date(eff) or eff < today:
            raise Refused("invalid", "Rules cannot start in the past")
        note = _text(p, "note", 200, 3)
        state["rulesets"] = state["rulesets"] + [{
            "version": latest + 1, "effective_from": eff, "by": who, "at": now, "note": note,
            "umbrella_tops_up": p.get("umbrella_tops_up") is not False, "rules": rules}]
        log("rules_published", "rules", "v%d from %s: %s" % (latest + 1, eff, note))
        result = {"version": latest + 1}

    elif name == "clear_week":
        steps = p.get("steps")
        if not isinstance(steps, list) or not 1 <= len(steps) <= 200 or any(
                not isinstance(s, dict) or s.get("kind") not in ("file", "assign") for s in steps):
            raise Refused("invalid", "Choose at least one step")
        moved = Refused("conflict", "The desk changed in the meantime. Check the plan again")
        for s in sorted(steps, key=lambda s: s["kind"] != "file"):  # filed cover can clear the next vendor
            if s["kind"] == "file":
                m = _find(base["inbox"], s.get("id"), "message")
                match = match_reply(base, state, ctx, m)
                if m["id"] in state["replies"] or not _sure(match) or match["entity_id"] != s.get("entity_id"):
                    raise moved
                state["replies"][m["id"]] = {"status": "filed", "entity_id": match["entity_id"], "by": who,
                                             "at": now, "phone_verified": False}
                log("reply_filed", match["entity_id"], "%s from %s" % (m["subject"], m["from"]))
            else:
                job = _find(base["jobs"], s.get("id"), "job")
                view = job_view(base, state, job)
                target = _find(base["vendors"], s.get("entity_id"), "vendor")
                current = by_id(base["vendors"], view["vendor_id"])
                if job["done"] or job["end"] < today or job["id"] in state["released"] or current is None \
                        or decide(base, state, ctx, view)["state"] != "held" \
                        or target["id"] not in alternatives(base, state, ctx, view):
                    raise moved
                if target["id"] == job["vendor_id"]:
                    state["assigned"].pop(job["id"], None)
                else:
                    state["assigned"][job["id"]] = target["id"]
                log("reassigned", job["id"], "%s to %s" % (job["title"], target["name"]))
        result = {"held": _held(base, state, ctx)}

    elif name == "advance":
        if not state["clock"]:
            raise Refused("invalid", "The date can only be moved in the demo")
        if not _is_int(p.get("days"), 60) or p["days"] < 1:
            raise Refused("invalid", "Move by 1 to 60 days")
        for row in state["queue"]:  # what was approved goes out before the day ends
            if row["status"] == "approved" and row["channel"] != "browser_step":
                row.update(status="sent", sent_at=now)
        state["clock"] = add_days(state["clock"], p["days"])
        log("clock_moved", None, state["clock"])
        ctx = {"today": state["clock"], "now": state["clock"] + now[10:]}

    sync(base, state, ctx)
    return result


def _plus_hours(now: str, hours: int) -> str:
    h = int(now[11:13]) + hours
    return add_days(now[:10], h // 24) + "T%02d%s" % (h % 24, now[13:])


# --------------------------------------------------------------------- audit pack
def pack_model(base: dict, state: dict, ctx: dict, property_id: str) -> dict:
    """Everything an owner, HOA board or insurer asks for about one property."""
    prop = _find(base["properties"], property_id, "property")
    owner = by_id(base["owners"], prop["owner_id"])
    jobs, vendor_ids = [], []
    for j in base["jobs"]:
        if j["property_id"] != property_id:
            continue
        view = job_view(base, state, j)
        d = decide(base, state, ctx, view)
        if view["vendor_id"] not in vendor_ids:
            vendor_ids.append(view["vendor_id"])
        rel = state["released"].get(j["id"])
        jobs.append({"id": j["id"], "title": j["title"], "vendor_id": view["vendor_id"],
                     "vendor": name_of(base, view["vendor_id"]), "start": j["start"],
                     "end": j["end"], "value": j["value"], "done": j["done"], "state": d["state"],
                     "rules": d["rules"], "gaps": [gap_text(g) for g in d["gaps"]],
                     "released_by": rel["by"] if rel else None, "released_at": rel["at"] if rel else None})
    overrides = [o for o in state["overrides"] if any(j["id"] == o["job_id"] for j in jobs)]
    documents = []
    for eid in vendor_ids + ([owner["id"]] if owner else []):
        for d in docs_of(base, state, eid):
            src = by_id(base["docs"], d["id"])
            documents.append({
                "entity_id": eid, "entity": entity(base, eid)["name"], "id": d["id"],
                "doc_type": d["doc_type"], "file": d["file"], "sha256": src["sha256"],
                "effective": d["values"].get("effective"), "expiry": d["values"].get("expiry"),
                "review": d["review"] or ("open" if d["doubts"] else "checked"),
                "included": d["doc_type"] in ("coi", "trade_license", "landlord_insurance", "hoa_rules")})
    refs = [j["id"] for j in jobs] + vendor_ids + ([owner["id"]] if owner else [])
    return {"property": prop, "owner": owner["name"] if owner else None, "as_of": ctx["today"],
            "jobs": jobs, "overrides": overrides, "documents": documents,
            "lapses": [dict(x, vendor_id=v, vendor=name_of(base, v))
                       for v in vendor_ids for x in lapses(base, state, v, ctx["today"])],
            "events": [e for e in state["log"] if e["entity_id"] in refs]}


def csv_cell(v: Any) -> str:
    """One CSV cell. A leading = + - @ would run as a formula in a spreadsheet, so it is quoted."""
    text = "" if v is None else "yes" if v is True else "no" if v is False else str(v)
    if text[:1] in ("=", "+", "-", "@", "\t", "\r"):
        text = "'" + text
    return '"%s"' % text.replace('"', '""')


def _csv(header: List[str], rows: List[list]) -> str:
    return "".join(",".join(csv_cell(c) for c in r) + "\r\n" for r in [header] + rows)


def _esc(v: Any) -> str:
    text = "" if v is None else str(v)
    for a, b in (("&", "&amp;"), ("<", "&lt;"), (">", "&gt;"), ('"', "&quot;"), ("'", "&#39;")):
        text = text.replace(a, b)
    return text


def _table(header: List[str], rows: List[list]) -> str:
    if not rows:
        return "<p>None.</p>"
    return "<table><tr>%s</tr>%s</table>" % (
        "".join("<th>%s</th>" % _esc(h) for h in header),
        "".join("<tr>%s</tr>" % "".join("<td>%s</td>" % _esc(c) for c in r) for r in rows))


STATE_LABEL = {"clear": "Clear", "override": "Override", "held": "On hold"}


def pack_files(base: dict, m: dict) -> Dict[str, str]:
    """The text files of an audit pack, byte for byte the same here and in the browser."""
    p = m["property"]
    jobs = [[j["id"], j["title"], j["vendor"], nice_date(j["start"]), nice_date(j["end"]),
             "$" + format(j["value"], ","), "Done" if j["done"] else "Booked", STATE_LABEL[j["state"]],
             "; ".join(j["gaps"]), "v%d" % j["rules"], j["released_by"], j["released_at"]]
            for j in m["jobs"]]
    docs = [[d["entity"], DOC_LABEL[d["doc_type"]], d["file"],
             nice_date(d["effective"]) if d["effective"] else "", nice_date(d["expiry"]) if d["expiry"] else "",
             {"confirmed": "Confirmed by a person", "checked": "Matched to the page",
              "open": "Not reviewed yet"}[d["review"]], "Yes" if d["included"] else "Withheld", d["sha256"]]
            for d in m["documents"]]
    overrides = [[o["id"], o["job_id"], name_of(base, o["vendor_id"]), ", ".join(o["codes"]),
                  base["policy"]["override"]["reasons"][o["reason"]], o["note"], o["by"], o["at"],
                  o["revoked_at"] or o["expires_at"]] for o in m["overrides"]]
    lapsed = [[x["vendor"], nice_date(x["from"]), nice_date(x["to"]), x["days"], ", ".join(x["jobs"])]
              for x in m["lapses"]]
    events = [[e["ts"], e["actor"], e["event"], e["entity_id"], e["detail"]] for e in m["events"]]
    job_head = ["Job", "Title", "Vendor", "Start", "End", "Value", "Stage", "Decision", "Gaps", "Rules",
                "Released by", "Released at"]
    doc_head = ["Party", "Document", "File", "From", "To", "Check", "In pack", "SHA-256"]
    over_head = ["Override", "Job", "Vendor", "Gaps", "Reason", "Note", "By", "At", "Ended"]
    lapse_head = ["Vendor", "From", "To", "Days", "Jobs in that time"]
    event_head = ["Time", "Who", "Event", "Record", "Detail"]
    html = (
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>%s</title><style>"
        "body{font:13px/1.5 'DM Sans',system-ui,sans-serif;color:#16231a;margin:36px;background:#fff}h1{font-size:24px;letter-spacing:-.02em;margin:0}"
        "h2{font-size:15px;margin:26px 0 10px}p{color:#5b675d}table{border-collapse:separate;border-spacing:0;width:100%%;border:1px solid #dfe5da;border-radius:12px}"
        "th,td{border-bottom:1px solid #e6ebe2;padding:7px 10px;text-align:left;vertical-align:top;"
        "overflow-wrap:anywhere}tr:last-child td{border-bottom:0}th{color:#5b675d;font-weight:500}@page{size:landscape;margin:12mm}</style></head><body>"
        "<h1>%s</h1><p>%s. Owner: %s. As of %s.</p><h2>Jobs</h2>%s<h2>Overrides</h2>%s"
        "<h2>Days without cover</h2>%s<h2>Documents</h2>%s</body></html>\n") % (
            _esc(p["address"]), _esc(p["address"]), _esc(base["company"]), _esc(m["owner"]),
            nice_date(m["as_of"]), _table(job_head, jobs), _table(over_head, overrides),
            _table(lapse_head, lapsed), _table(doc_head, docs))
    return {"index.html": html, "jobs.csv": _csv(job_head, jobs), "documents.csv": _csv(doc_head, docs),
            "overrides.csv": _csv(over_head, overrides), "lapses.csv": _csv(lapse_head, lapsed),
            "activity.csv": _csv(event_head, events)}
