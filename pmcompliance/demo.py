"""Run the pipeline offline and write out/report.html and site/.

    python -m pmcompliance.demo [--as-of YYYY-MM-DD] [--api-down] [--live]

The demo pins the date (default 2026-11-13) and uses a fixed clock so its output is reproducible.
It starts from a fresh state and first plays the two weeks before: two earlier audits whose
messages a person approved and sent.
"""
from __future__ import annotations

import argparse
import os
from datetime import date, datetime, timedelta

from . import report, site
from .pipeline import AuditRun, Paths, run_audit
from .store import NotApproved, Store

DEMO_AS_OF = date(2026, 11, 13)
MANAGER = "Dana Whitfield"


def fixed_clock(as_of: date):
    t = [datetime(as_of.year, as_of.month, as_of.day, 9, 0, 0)]

    def now() -> str:
        t[0] += timedelta(seconds=1)
        return t[0].strftime("%Y-%m-%dT%H:%M:%SZ")
    return now


def play(paths: Paths, store: Store, as_of: date, mode: str = "offline",
         api_available: bool = True) -> AuditRun:
    """The demo history, ending with the audit of `as_of`."""
    for days in (11, 7):
        run_audit(paths, store, as_of=as_of - timedelta(days=days), mode=mode,
                  api_available=api_available)
        ids = [r["id"] for r in store.items("pending") if r["channel"] == "email"]
        for i in ids:
            store.decide(i, MANAGER)
        if ids:
            store.send(ids, paths.outbox)
    return run_audit(paths, store, as_of=as_of, mode=mode, api_available=api_available)


def fresh(paths: Paths) -> None:
    os.makedirs(paths.out, exist_ok=True)
    for p in (paths.db, paths.db + "-wal", paths.db + "-shm", paths.outbox):
        if os.path.exists(p):
            os.remove(p)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--as-of", type=date.fromisoformat, default=DEMO_AS_OF)
    ap.add_argument("--api-down", action="store_true", help="simulate the Buildium API failing")
    ap.add_argument("--live", action="store_true", help="call Claude instead of replaying fixtures")
    ap.add_argument("--no-site", action="store_true", help="skip writing site/")
    args = ap.parse_args(argv)

    paths = Paths()
    fresh(paths)
    store = Store(paths.db, clock=fixed_clock(args.as_of))
    mode = "live" if args.live else "offline"
    run = play(paths, store, args.as_of, mode, not args.api_down)
    print("Audit as of %s (%s): %d vendors, %d owners, %d drafts"
          % (run.as_of, mode, len(run.vendors), len(run.owners), len(store.items())))
    for note in run.notes + ["skipped " + s for s in run.skipped]:
        print("  note:", note)
    if not args.no_site:
        print("Site:   %s" % site.write_site(run, store, os.path.join(os.path.dirname(paths.out), "site"),
                                            paths))
    again = run_audit(paths, store, as_of=args.as_of, mode=mode, api_available=not args.api_down)
    print("Same audit again: %d new drafts" % len(again.new_items))
    pending = next((q for q in store.items("pending") if q["channel"] == "email"), None)
    if pending:
        try:
            store.send([pending["id"]], paths.outbox)
        except NotApproved as exc:
            print("Send refused as expected: %s" % exc)

    report_path = os.path.join(paths.out, "report.html")
    with open(report_path, "w", encoding="utf-8") as fh:
        fh.write(report.render(run, store))
    print("Report: %s" % report_path)
    store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
