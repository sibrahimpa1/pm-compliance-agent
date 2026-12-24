"""Command line.

    python -m pmcompliance audit [--as-of DATE] [--live] [--record] [--api-down]
    python -m pmcompliance jobs                       which jobs may go ahead, and why not
    python -m pmcompliance do COMMAND JSON --by NAME [--role manager]
    python -m pmcompliance impact RULES.json [--from DATE]
    python -m pmcompliance pack P-306 [-o FILE.zip]
    python -m pmcompliance queue [--status pending] | approve ID --by NAME | reject ID --by NAME
    python -m pmcompliance send ID [ID ...] | --all-approved
    python -m pmcompliance verify-log
    python -m pmcompliance user add EMAIL --name NAME --role ROLE | user disable EMAIL
    python -m pmcompliance serve [--port 8080] [--demo]
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import secrets
import sys
from datetime import date

from . import desk, report
from .extract import ExtractionError
from .pipeline import Paths, run_audit
from .store import NotApproved, Store


def _parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="pmcompliance")
    ap.add_argument("--db", help="SQLite state file (default out/state.db)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("audit", help="read documents and queue drafts")
    a.add_argument("--as-of", type=date.fromisoformat, default=None,
                   help="evaluate expiry as of this date (default today)")
    a.add_argument("--live", action="store_true", help="call Claude (needs ANTHROPIC_API_KEY)")
    a.add_argument("--record", action="store_true", help="with --live: save results as fixtures")
    a.add_argument("--api-down", action="store_true", help="simulate the Buildium API failing")
    sub.add_parser("jobs", help="dispatch decision for every booked job")
    sub.add_parser("plan", help="steps that would get jobs on hold moving")
    d = sub.add_parser("do", help="run one desk command, e.g. release '{\"job_ids\": [\"W-511\"]}'")
    d.add_argument("name", choices=sorted(desk.COMMANDS))
    d.add_argument("payload")
    d.add_argument("--by", required=True)
    d.add_argument("--role", choices=sorted(desk.ROLES), default="coordinator")
    i = sub.add_parser("impact", help="what a changed rule list would do to booked jobs")
    i.add_argument("rules", help="JSON file with a list of rules")
    i.add_argument("--from", dest="start", type=date.fromisoformat)
    p = sub.add_parser("pack", help="write the audit pack of a property")
    p.add_argument("property")
    p.add_argument("-o", "--output")
    q = sub.add_parser("queue", help="list queue items")
    q.add_argument("--status")
    for name in ("approve", "reject"):
        x = sub.add_parser(name)
        x.add_argument("id", type=int)
        x.add_argument("--by", required=True, help="name of the person deciding")
    s = sub.add_parser("send", help="send approved items through the stub sender")
    s.add_argument("ids", type=int, nargs="*")
    s.add_argument("--all-approved", action="store_true")
    sub.add_parser("verify-log", help="check the audit log chain")
    u = sub.add_parser("user", help="people who can sign in")
    us = u.add_subparsers(dest="action", required=True)
    add = us.add_parser("add", help="add or change; the password is asked for")
    add.add_argument("email")
    add.add_argument("--name", required=True)
    add.add_argument("--role", choices=sorted(desk.ROLES), required=True)
    us.add_parser("disable").add_argument("email")
    v = sub.add_parser("serve", help="run the web app")
    v.add_argument("--host", default="127.0.0.1")
    v.add_argument("--port", type=int, default=8080)
    v.add_argument("--public-host", action="append", default=[],
                   help="host name the app is reached under behind a TLS proxy")
    v.add_argument("--live", action="store_true")
    v.add_argument("--demo", action="store_true", help="fresh synthetic data on a fixed date")
    return ap


def _serve(args: argparse.Namespace, paths: Paths) -> int:
    from . import auth, demo
    from .server import App, serve

    if args.demo:
        paths.out = os.path.join(paths.out, "demo")
        demo.fresh(paths)
        store = Store(paths.db)
        demo.play(paths, store, demo.DEMO_AS_OF)
        password = secrets.token_urlsafe(12)
        for name, role in (("Dana Whitfield", "manager"), ("Alex Moreno", "coordinator"),
                           ("Kim Park", "viewer")):
            email = name.split()[0].lower() + "@desk.example.com"
            auth.add_user(store, email, name, role, password)
            print("%-12s %s" % (role, email))
        print("password     %s" % password)
        store.close()
    app = App(paths, [h.lower() for h in args.public_host], secure_cookie=bool(args.public_host),
              mode="live" if args.live else "offline",
              fixed_day=demo.DEMO_AS_OF if args.demo else None)
    if not args.demo:
        app.audit()
    serve(app, args.host, args.port)
    return 0


def main(argv=None) -> int:
    args = _parser().parse_args(argv)
    paths = Paths()
    if args.cmd == "serve":
        return _serve(args, paths)
    store = Store(args.db or paths.db)
    try:
        if args.cmd == "audit":
            mode = "live" if args.live else "offline"
            run = run_audit(paths, store, as_of=args.as_of, mode=mode,
                            api_available=not args.api_down, record=args.record)
            for _rec, res in run.vendors + run.owners:
                flag = "  DISPATCH PAUSED" if res.dispatch_paused else ""
                print("%-6s %-40s %s%s" % (res.entity_id, res.name, res.status, flag))
            print("%d new queue items" % len(run.new_items))
            out = os.path.join(paths.out, "report.html")
            with open(out, "w", encoding="utf-8") as fh:
                fh.write(report.render(run, store))
            print("report: %s" % out)
        elif args.cmd in ("jobs", "impact", "plan"):
            saved = store.desk()
            if saved is None:
                raise ValueError("run the audit first")
            base, state = saved["base"], saved["state"]
            ctx = store.context(state)
            if args.cmd == "jobs":
                for j in desk.open_jobs(base, state, ctx["today"]):
                    v = desk.decide(base, state, ctx, j)
                    print("%-6s %s  %-9s %-30s %s" % (
                        j["id"], j["start"], desk.STATE_LABEL[v["state"]], desk.name_of(base, j["vendor_id"]),
                        "; ".join(desk.gap_text(g) for g in v["gaps"])))
            elif args.cmd == "plan":
                found = desk.plan(base, state, ctx)
                for s in found["steps"]:
                    print("%-6s %s %s  clears %s" % (s["kind"], s["id"], desk.name_of(base, s["entity_id"]),
                                                    ", ".join(s["clears"])))
                print("on hold: %d now, %d after" % (len(found["before"]), len(found["after"])))
            else:
                with open(args.rules, encoding="utf-8") as fh:
                    rules = desk.check_rules(base, json.load(fh))
                start = args.start.isoformat() if args.start else ctx["today"]
                r = desk.rules_impact(base, state, ctx, rules, True, start)
                print("newly held:  %s" % (", ".join(r["newly_held"]) or "none"))
                print("newly clear: %s" % (", ".join(r["newly_clear"]) or "none"))
                for v in r["vendors"]:
                    print("%s: %s" % (desk.name_of(base, v["vendor_id"]),
                                      "; ".join([desk.gap_text(g) for g in v["added"]]
                                                + ["no longer needed: " + c for c in v["removed"]])))
        elif args.cmd == "do":
            payload = json.loads(args.payload)
            if not isinstance(payload, dict):
                raise ValueError("the payload is a JSON object")
            print(json.dumps(store.command({"name": args.by, "role": args.role}, args.name, payload)))
        elif args.cmd == "pack":
            from . import pack
            data = pack.build(store, paths, args.property, "command line")
            out = args.output or os.path.join(paths.out, "audit-pack-%s.zip" % args.property)
            with open(out, "wb") as fh:
                fh.write(data)
            print(out)
        elif args.cmd == "queue":
            for r in store.items(args.status):
                print("#%-3d %-9s %-17s %-6s %s" % (r["id"], r["status"], r["kind"],
                                                  r["entity_id"], r["subject"]))
        elif args.cmd in ("approve", "reject"):
            store.decide(args.id, args.by, approve=args.cmd == "approve")
            print("#%d %s by %s" % (args.id, {"approve": "approved", "reject": "rejected"}[args.cmd], args.by))
        elif args.cmd == "send":
            store.recover_sends(paths.outbox)
            ids = [r["id"] for r in store.items("approved")] if args.all_approved else args.ids
            result = store.send(ids, paths.outbox)
            print("sent: %s  refused: %s" % (result["sent"], result["refused"]))
        elif args.cmd == "verify-log":
            bad = store.verify_log()
            print("intact" if bad is None else "entry %d does not match the chain" % bad)
            return 0 if bad is None else 1
        elif args.cmd == "user":
            from . import auth
            if args.action == "add":
                password = getpass.getpass("Password: ")
                if password != getpass.getpass("Again: "):
                    raise ValueError("the passwords differ")
                auth.add_user(store, args.email, args.name, args.role, password)
                print("saved")
            elif not auth.disable_user(store, args.email):
                raise ValueError("no such user")
    except (NotApproved, desk.Refused) as exc:
        print("refused: %s" % exc, file=sys.stderr)
        return 2
    except (KeyError, ValueError, ExtractionError, OSError) as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 1
    finally:
        store.close()
    return 0
