"""Render the audit as one self-contained HTML file (no external assets)."""
from __future__ import annotations

import html
import json
from typing import List, Optional

from .checks import EntityResult, Finding
from .pipeline import AuditRun
from .store import Store

PILL_TEXT = {"compliant": "Compliant", "expiring_soon": "Expiring soon", "expired": "Expired",
             "missing": "Missing", "needs_review": "Needs review", "pending": "Pending approval",
             "approved": "Approved", "rejected": "Rejected", "sent": "Sent", "closed": "No longer needed", "verified": "Verified", "sending": "Sending",
             "na": "Not required"}

KIND_TEXT = {"renewal_reminder": "Renewal reminder", "document_request": "Document request",
             "owner_followup": "Owner follow-up", "review_task": "Review task",
             "buildium_change": "Buildium change"}

CSS = """
:root{--ink:#16231a;--muted:#5b675d;--line:#e3e8df;--ok:#0b6b4b;--bad:#ad1f41;--warn:#8a4b06}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(900px 420px at 88% -120px,#e2efcd,transparent),radial-gradient(800px 420px at 8% -160px,#d5e8da,transparent),#f4f5f0;
background-repeat:no-repeat;color:var(--ink);font:14px/1.5 "DM Sans",system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;font-variant-numeric:tabular-nums}
.wrap{max-width:1360px;margin:0 auto;padding:36px 32px 48px}
h1{font-size:28px;line-height:1.2;letter-spacing:-.03em;font-weight:600;margin:0}
h2{font-size:16px;font-weight:600;margin:32px 0 12px}
p{margin:6px 0;color:var(--muted)}
.scroll{overflow-x:auto;background:#fff;border:1px solid var(--line);border-radius:18px;box-shadow:0 14px 32px -18px rgb(18 40 24/.16)}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-size:12px;font-weight:500;color:var(--muted);padding:13px 16px;border-bottom:1px solid var(--line);vertical-align:bottom}
td{padding:14px 16px;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:0}
.name{font-weight:600}
.small,.why{font-size:12px;color:var(--muted)}
.why{max-width:260px}
.mono{color:var(--muted)}
.pill,.active,.paused{display:inline-block;font-size:12px;font-weight:550;white-space:nowrap;padding:3px 10px;border-radius:99px;background:#eef1ec;color:var(--muted)}
.compliant,.sent,.verified,.active{background:#e2f4ea;color:var(--ok)}
.expired,.missing,.paused{background:#fde8ec;color:var(--bad)}
.expiring_soon,.pending,.needs_review{background:#fdf0d9;color:var(--warn)}
.ok{color:var(--ok)}.warn{color:var(--warn)}
.quote{margin:0 0 6px}
.src{color:var(--muted);font-size:12px}
details{margin-top:16px} summary{cursor:pointer;font-weight:550;margin-bottom:12px}
footer{margin-top:28px;font-size:12px;color:var(--muted)}
@media(max-width:640px){.wrap{padding:24px 16px 40px}}
@media print{.wrap{padding:0}.scroll{box-shadow:none}}
"""


def e(s: object) -> str:
    return html.escape("" if s is None else str(s))


def pill(status: str) -> str:
    return '<span class="pill %s">%s</span>' % (e(status), e(PILL_TEXT.get(status, status)))


def doc_cell(f: Optional[Finding]) -> str:
    if f is None:
        return pill("na")
    out = [pill(f.status)]
    if f.expiry:
        out.append('<div class="small">exp. %s</div>' % e(f.expiry.isoformat()))
    if f.extraction and f.extraction.route == "vision":
        out.append('<div class="small">read from scan</div>')
    if f.status != "compliant" and f.reasons:
        out.append('<div class="why">%s</div>' % e("; ".join(f.reasons)))
    return "".join(out)


def _evidence_rows(results: List[EntityResult]) -> str:
    rows = []
    for res in results:
        for f in res.findings:
            if f.status == "compliant" or not f.extraction:
                continue
            ex = f.extraction
            keys = [k for k in ("insured_name", "legal_name", "licensee_name", "owner_name",
                                "expiry_date", "per_occurrence_limit", "additional_insured",
                                "signature") if k in ex.fields]
            quotes = []
            for k in keys:
                fld = ex.fields[k]
                check = ('<span class="ok">&#10003; found in text</span>' if fld.verified
                         else '<span class="warn">not checkable (scan)</span>'
                         if fld.verified is None else '<span class="warn">not found</span>')
                quotes.append('<div class="quote">&ldquo;%s&rdquo;<div class="src">%s, '
                              'page %d, confidence %.2f, %s</div></div>'
                              % (e(fld.line), e(k), fld.page, fld.confidence, check))
            rows.append("<tr><td><div class='name'>%s</div><div class='small'>%s</div></td>"
                        "<td>%s<div class='small'>%s</div></td><td>%s</td><td>%s</td></tr>"
                        % (e(res.name), e(res.entity_id), e(f.label),
                           e(ex.path.split("/data/")[-1]), pill(f.status), "".join(quotes)))
    return "".join(rows)


def _all_fields(results: List[EntityResult]) -> str:
    rows = []
    for res in results:
        for f in res.findings:
            if not f.extraction:
                continue
            for k, fld in sorted(f.extraction.fields.items()):
                rows.append("<tr><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td class='mono'>"
                            "p.%d, %.2f, %s</td></tr>"
                            % (e(res.entity_id), e(f.label), e(k), e(fld.value), fld.page,
                               fld.confidence, e(f.extraction.extractor)))
    return "".join(rows)


def render(run: AuditRun, store: Store) -> str:
    vendors = [r for _rec, r in run.vendors]
    owners = [r for _rec, r in run.owners]
    queue = store.items()
    pending = sum(1 for q in queue if q["status"] == "pending")

    v_rows = []
    for rec, res in run.vendors:
        dispatch = ('<span class="paused">Dispatch paused</span>' if res.dispatch_paused
                    else '<span class="active">Active</span>')
        v_rows.append(
            "<tr><td><div class='name'>%s</div><div class='small'>%s, %s</div></td>"
            "<td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td></tr>"
            % (e(res.name), e(res.entity_id), e(res.detail.upper() if res.detail == "hvac"
                                                else res.detail.title()),
               pill(res.status), doc_cell(res.finding("coi")), doc_cell(res.finding("w9")),
               doc_cell(res.finding("trade_license")), dispatch))

    o_rows = []
    for rec, res in run.owners:
        needed = [f.label for f in res.findings if f.status in ("missing", "expired",
                                                                "expiring_soon")]
        needed_html = ("<br>".join(e(n) for n in needed) if needed
                       else '<span class="small">Nothing</span>')
        o_rows.append(
            "<tr><td><div class='name'>%s</div><div class='small'>%s, %s</div></td>"
            "<td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td></tr>"
            % (e(res.name), e(res.entity_id), e(res.detail), pill(res.status),
               doc_cell(res.finding("w9")), doc_cell(res.finding("landlord_insurance")),
               doc_cell(res.finding("management_agreement")),
               doc_cell(res.finding("direct_deposit")), doc_cell(res.finding("hoa_rules")),
               needed_html))

    q_rows = []
    for q in queue:
        payload = json.loads(q["payload"] or "{}")
        to = q["recipient"] or ""
        if q["kind"] == "buildium_change":
            to = "Buildium via %s" % ("API" if payload.get("tier") == "api" else "browser step")
        q_rows.append("<tr><td class='mono'>#%d</td><td>%s</td><td><div class='name'>%s</div>"
                      "<div class='small'>%s</div></td><td>%s<div class='small'>to %s</div></td>"
                      "<td>%s%s</td><td class='mono'>%s</td></tr>"
                      % (q["id"], e(KIND_TEXT.get(q["kind"], q["kind"])), e(q["entity_name"]),
                         e(q["entity_id"]), e(q["subject"]), e(to), pill(q["status"]),
                         ("<div class='small'>by %s</div>" % e(q["decided_by"])
                          if q["decided_by"] else ""), e(q["idem_key"])))

    a_rows = "".join("<tr><td class='mono'>%s</td><td>%s</td><td>%s</td><td>%s</td>"
                     "<td>%s</td></tr>" % (e(a["ts"]), e(a["actor"]), e(a["event"]),
                                          e(a["entity_id"] or ""), e(a["detail"]))
                     for a in store.audit(14))

    n_ok_v = sum(1 for r in vendors if r.status == "compliant")
    n_ok_o = sum(1 for r in owners if r.status == "compliant")
    n_paused = sum(1 for r in vendors if r.dispatch_paused)
    notes = "".join("<p class='hint'>%s</p>" % e(n) for n in run.notes + [
        "Skipped %s" % s for s in run.skipped])

    return """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Compliance audit %(as_of)s</title><style>%(css)s</style></head>
<body><div class="wrap">
<h1>Compliance audit, %(as_of)s</h1>
<p>Synthetic data. %(ok_v)d of %(n_v)d vendors in order, %(paused)d without cover.
%(ok_o)d of %(n_o)d owner files complete. %(pending)d drafts waiting.</p>
<h2>Vendors</h2>
%(notes)s
<div class="scroll"><table><thead><tr><th>Vendor</th><th>Overall</th><th>Certificate of insurance</th><th>W-9</th>
<th>Trade licence</th><th>Dispatch</th></tr></thead><tbody>%(v_rows)s</tbody></table></div>

<h2>Owners</h2>
<div class="scroll"><table><thead><tr><th>Owner</th><th>Overall</th><th>W-9</th><th>Landlord insurance</th>
<th>Mgmt agreement</th><th>Direct deposit</th><th>HOA rules</th><th>Still needed</th></tr></thead>
<tbody>%(o_rows)s</tbody></table></div>

<h2>Drafts</h2>
<div class="scroll"><table><thead><tr><th>#</th><th>Type</th><th>For</th><th>Subject</th><th>Status</th>
<th>Idempotency key</th></tr></thead><tbody>%(q_rows)s</tbody></table></div>

<h2>Evidence</h2>
<div class="scroll"><table><thead><tr><th>Entity</th><th>Document</th><th>Status</th><th>Quoted evidence</th></tr>
</thead><tbody>%(evidence)s</tbody></table></div>
<details><summary>All extracted fields (%(n_fields)d)</summary>
<div class="scroll"><table><thead><tr><th>Entity</th><th>Document</th><th>Field</th>
<th>Value</th><th>Source</th></tr></thead><tbody>%(all_fields)s</tbody></table></div></details>

<h2>Audit log (latest)</h2>
<div class="scroll"><table><thead><tr><th>Time (UTC)</th><th>Actor</th><th>Event</th><th>Entity</th><th>Detail</th>
</tr></thead><tbody>%(a_rows)s</tbody></table></div>

<footer>Synthetic data. Not affiliated with Buildium, LeadSimple, QuickBooks or DocuSign.
Generated by pm-compliance-agent.</footer>
</div></body></html>
""" % {
        "css": CSS, "as_of": e(run.as_of.isoformat()),
        "mode": "offline replay (sample fixtures)" if run.mode == "offline" else "live model",
        "ok_v": n_ok_v, "n_v": len(vendors), "paused": n_paused, "ok_o": n_ok_o,
        "n_o": len(owners), "pending": pending, "notes": notes, "v_rows": "".join(v_rows),
        "o_rows": "".join(o_rows), "q_rows": "".join(q_rows),
        "evidence": _evidence_rows(vendors + owners),
        "n_fields": sum(len(f.extraction.fields) for r in vendors + owners for f in r.findings
                        if f.extraction),
        "all_fields": _all_fields(vendors + owners), "a_rows": a_rows,
    }
