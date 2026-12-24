"""The web app with a real backend: sign-in, roles, SQLite, uploads, audit packs.

Standard library only. Meant to sit on localhost or behind a TLS proxy. Every decision goes
through Store.command, so the browser proposes and desk.py decides.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import sys
import tempfile
import threading
import traceback
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlsplit

from . import auth, desk, pack, probe, site
from .pipeline import ENTITY_ID, Paths, run_audit
from .store import NotApproved, Store, _parse_ts

MAX_JSON = 256 * 1024
MAX_UPLOAD = 10 * 1024 * 1024
LOG_ROWS = 400
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
       "connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
STATUS = {"forbidden": 403, "invalid": 400, "conflict": 409}


class HttpError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


class App:
    def __init__(self, paths: Paths, hosts: List[str], secure_cookie: bool = False, mode: str = "offline",
                 fixed_day: Optional[date] = None, send_delay: int = 60) -> None:
        self.paths, self.mode, self.secure_cookie = paths, mode, secure_cookie
        self.hosts = {h.lower() for h in hosts}
        self.fixed_day, self.send_delay = fixed_day, send_delay
        self.per_address = auth.Throttle(5)
        self.per_client = auth.Throttle(30)  # a whole office can share one address
        self.audit_lock = threading.Lock()
        self.stop = threading.Event()
        self.audited: Optional[date] = None

    def store(self) -> Store:
        return Store(self.paths.db)

    def audit(self) -> int:
        """Read the directory and documents again. One at a time; decisions keep working meanwhile."""
        with self.audit_lock:
            store = self.store()
            try:
                saved = store.desk()
                clock = saved["state"]["clock"] if saved else None
                day = date.fromisoformat(clock) if clock else self.fixed_day
                run = run_audit(self.paths, store, as_of=day, mode=self.mode, follow=bool(clock))
                self.audited = date.today()
                return len(run.new_items)
            finally:
                store.close()

    def deliver(self) -> None:
        """Send what was approved at least `send_delay` seconds ago; until then it can be undone."""
        store = self.store()
        try:
            store.recover_sends(self.paths.outbox)
            now = _parse_ts(store.stamp())
            due = []
            for r in store.items("approved"):
                at = _parse_ts(r["decided_at"])
                waited = (now - at).total_seconds() if now and at else 0
                if r["channel"] != "browser_step" and (waited >= self.send_delay or waited < 0):
                    due.append(r["id"])
            for i in due:
                try:
                    store.send([i], self.paths.outbox)
                except NotApproved:
                    pass  # undone in the last moment
        finally:
            store.close()

    def deliver_now(self, store: Store) -> None:
        """Demo only: what was approved goes out before the date moves."""
        ids = [r["id"] for r in store.items("approved") if r["channel"] != "browser_step"]
        if ids and self.fixed_day is not None:
            store.send(ids, self.paths.outbox)

    def background(self, every: float = 15) -> None:
        while not self.stop.wait(every):
            try:
                self.deliver()
                if self.fixed_day is None and self.audited != date.today():
                    self.audit()  # a new day: expiries move and the next reminders fall due
            except Exception:
                traceback.print_exc(file=sys.stderr)


class Handler(BaseHTTPRequestHandler):
    app: App
    server_version = "ComplianceDesk"
    sys_version = ""
    timeout = 30

    # ---------------------------------------------------------------- plumbing
    def log_message(self, format: str, *args: Any) -> None:
        path = urlsplit(self.path).path if hasattr(self, "path") else "-"
        sys.stderr.write("%s %s %s\n" % (self.command, path, args[1] if len(args) > 1 else "-"))

    def reply(self, status: int, body: bytes = b"", kind: str = "application/json",
              headers: Optional[Dict[str, str]] = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cache-Control", "no-store")
        if self.app.secure_cookie:
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def json(self, status: int, value: Any, headers: Optional[Dict[str, str]] = None) -> None:
        self.reply(status, json.dumps(value).encode("utf-8"), headers=headers)

    def body(self, limit: int) -> bytes:
        try:
            size = int(self.headers.get("Content-Length") or "")
        except ValueError:
            raise HttpError(411, "Content-Length is required")
        if size < 0 or size > limit:
            self.close_connection = True
            raise HttpError(413, "The request is too large")
        data = self.rfile.read(size)
        if len(data) != size:
            raise HttpError(400, "The request was cut short")
        return data

    def json_body(self) -> dict:
        if (self.headers.get("Content-Type") or "").split(";")[0].strip() != "application/json":
            raise HttpError(415, "Send JSON")
        try:
            value = json.loads(self.body(MAX_JSON), parse_constant=_no_constant)
        except (ValueError, RecursionError):
            raise HttpError(400, "Not valid JSON")
        if not isinstance(value, dict):
            raise HttpError(400, "Send a JSON object")
        return value

    def token(self) -> str:
        for part in (self.headers.get("Cookie") or "").split(";"):
            name, _, value = part.strip().partition("=")
            if name == "cd_session":
                return value
        return ""

    def user(self, store: Store, least: str = "viewer", write: bool = False) -> Dict[str, str]:
        person = auth.who(store, self.token())
        if person is None:
            raise HttpError(401, "Sign in to continue")
        if write and not secrets.compare_digest(self.headers.get("X-CSRF-Token") or "", person["csrf"]):
            raise HttpError(403, "The page is out of date. Reload it")
        if desk.ROLES[person["role"]] < desk.ROLES[least]:
            raise HttpError(403, "Your role cannot do this")
        return person

    def dispatch(self) -> None:
        store: Optional[Store] = None
        try:
            # Any page on the web can point a name at 127.0.0.1, so the Host has to be ours.
            if (self.headers.get("Host") or "").lower() not in self.app.hosts:
                raise HttpError(421, "Unknown host")
            origin = self.headers.get("Origin")
            if self.command == "POST" and origin and urlsplit(origin).netloc.lower() not in self.app.hosts:
                raise HttpError(403, "Cross-site request refused")
            url = urlsplit(self.path)
            for method, pattern, action in ROUTES:
                m = pattern.match(url.path)
                if m and method == ("GET" if self.command == "HEAD" else self.command):
                    store = self.app.store()
                    action(self, store, *m.groups(), **({"query": parse_qs(url.query)}
                                                       if action in WITH_QUERY else {}))
                    return
            raise HttpError(404, "Not found")
        except HttpError as exc:
            self.json(exc.status, {"error": str(exc)})
        except desk.Refused as exc:
            self.json(STATUS[exc.code], {"error": str(exc), "code": exc.code})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
        except Exception:
            ref = secrets.token_hex(4)
            sys.stderr.write("error %s\n" % ref)
            traceback.print_exc(file=sys.stderr)
            self.json(500, {"error": "Something went wrong here (reference %s)" % ref})
        finally:
            if store is not None:
                store.close()

    do_GET = do_POST = do_HEAD = dispatch

    # ------------------------------------------------------------------ routes
    def asset(self, store: Store, name: str) -> None:
        if name == "dm-sans.woff2":
            self.reply(200, site.font(), "font/woff2")
            return
        name = name or "index.html"
        kinds = {"html": "text/html; charset=utf-8", "css": "text/css; charset=utf-8",
                 "js": "text/javascript; charset=utf-8"}
        self.reply(200, site.served_asset(name).encode("utf-8"), kinds[name.rsplit(".", 1)[1]])

    def health(self, store: Store) -> None:
        self.json(200, {"ok": True})

    def ready(self, store: Store) -> None:
        ok = store.desk() is not None
        self.json(200 if ok else 503, {"ok": ok})

    def login(self, store: Store) -> None:
        p = self.json_body()
        email, password = p.get("email"), p.get("password")
        if not isinstance(email, str) or not isinstance(password, str):
            raise HttpError(400, "Enter your email and password")
        address, client = email.strip().lower()[:254], self.client_address[0]
        if self.app.per_address.blocked(address) or self.app.per_client.blocked(client):
            raise HttpError(429, "Too many attempts. Try again in 15 minutes")
        session = auth.sign_in(store, email, password)
        if session is None:
            self.app.per_address.failed(address)
            self.app.per_client.failed(client)
            raise HttpError(401, "The email or password is wrong")
        self.app.per_address.clear(address)
        self.json(200, {"ok": True}, {"Set-Cookie": "cd_session=%s; Path=/; HttpOnly; SameSite=Strict; "
                                      "Max-Age=%d%s" % (session["token"], auth.SESSION_SECONDS,
                                                        "; Secure" if self.app.secure_cookie else "")})

    def logout(self, store: Store) -> None:
        self.user(store, write=True)
        auth.sign_out(store, self.token())
        self.json(200, {"ok": True}, {"Set-Cookie": "cd_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"})

    def _state(self, store: Store, person: Dict[str, str]) -> dict:
        saved = store.desk(with_log=LOG_ROWS)
        if saved is None:
            raise HttpError(503, "The first audit has not run yet")
        return {"version": saved["version"], "base": saved["base"], "state": saved["state"],
                "ctx": store.context(saved["state"]), "csrf": person["csrf"],
                "user": {"name": person["name"], "role": person["role"], "email": person["email"]}}

    def state(self, store: Store, query: Dict[str, List[str]]) -> None:
        person = self.user(store)
        row = store.conn.execute("SELECT version, (SELECT max(id) FROM audit_log) AS last FROM desk").fetchone()
        saved = store.desk() if row else None
        tag = '""'
        if saved:  # an override also ends, and a day also starts, without anybody writing to the desk
            now = saved["state"]
            ctx = store.context(now)
            live = sum(1 for o in now["overrides"] if not o["revoked_at"] and o["expires_at"] > ctx["now"])
            tag = '"%s-%s-%s-%s-%d"' % (row["version"], row["last"], person["role"], ctx["today"], live)
        if saved and self.headers.get("If-None-Match") == tag:
            self.reply(304, headers={"ETag": tag})
            return
        self.json(200, self._state(store, person), {"ETag": tag})

    def command_route(self, store: Store) -> None:
        person = self.user(store, write=True)
        p = self.json_body()
        cid, name, payload = p.get("id"), p.get("name"), p.get("payload")
        if not isinstance(cid, str) or not re.match(r"\A[A-Za-z0-9-]{8,64}\Z", cid) \
                or not isinstance(name, str) or not isinstance(payload, dict):
            raise HttpError(400, "The request is incomplete")
        if name == "advance" and not store.ran(cid):
            saved = store.desk()
            if saved:  # refused moves must not send anything
                desk.apply(saved["base"], saved["state"], store.context(saved["state"]), person, name, payload)
            self.app.deliver_now(store)
        result = store.command({"name": person["name"], "role": person["role"]}, name, payload,
                               command_id=cid)
        self.json(200, dict(self._state(store, person), result=result))

    def audit_route(self, store: Store) -> None:
        self.user(store, "coordinator", write=True)
        self.json(200, {"new": self.app.audit()})

    def _doc(self, store: Store, doc_id: str) -> Tuple[dict, str]:
        saved = store.desk()
        doc = desk.by_id(saved["base"]["docs"], doc_id) if saved else None
        if saved is None or doc is None:
            raise HttpError(404, "Not found")
        review = saved["state"]["docs"].get(doc_id)
        return doc, review["doc_type"] if review and review["status"] == "confirmed" else doc["doc_type"]

    def page(self, store: Store, doc_id: str) -> None:
        person = self.user(store)
        _doc, doc_type = self._doc(store, doc_id)
        pages = store.page(doc_id) or []
        if doc_type in desk.SENSITIVE and person["role"] != "manager":
            pages = [dict(p, image=None, withheld=bool(p["image"])) for p in pages]
        self.json(200, pages)

    def original(self, store: Store, doc_id: str) -> None:
        person = self.user(store, "coordinator")
        doc, doc_type = self._doc(store, doc_id)
        if doc_type in desk.SENSITIVE and person["role"] != "manager":
            raise HttpError(403, "Only a manager can open tax and bank forms")
        data = pack.read_original(self.app.paths, doc)
        store.log(person["name"], "original_opened", doc["entity_id"], doc["file"])
        self.reply(200, data, "application/pdf",
                   {"Content-Disposition": 'attachment; filename="%s.pdf"' % doc_id})

    def activity(self, store: Store) -> None:
        self.user(store)
        rows = store.conn.execute("SELECT ts, actor, event, entity_id, detail FROM audit_log ORDER BY id")
        text = desk._csv(["Time", "Who", "Event", "Record", "Detail"], [list(r) for r in rows])
        self.reply(200, text.encode("utf-8"), "text/csv; charset=utf-8",
                   {"Content-Disposition": 'attachment; filename="activity.csv"'})

    def pack_route(self, store: Store, property_id: str) -> None:
        person = self.user(store, "coordinator")
        data = pack.build(store, self.app.paths, property_id, person["name"])
        self.reply(200, data, "application/zip",
                   {"Content-Disposition": 'attachment; filename="audit-pack-%s.zip"' % property_id})

    def upload(self, store: Store, query: Dict[str, List[str]]) -> None:
        person = self.user(store, "coordinator", write=True)
        entity_id = (query.get("entity") or [""])[0]
        saved = store.desk()
        if not ENTITY_ID.match(entity_id) or not saved or desk.entity(saved["base"], entity_id) is None:
            raise HttpError(400, "Choose who this belongs to")
        name = re.sub(r"[^A-Za-z0-9 ._()-]", "_", (query.get("name") or [""])[0])[-80:].strip(" .") or "file.pdf"
        data = self.body(MAX_UPLOAD)
        if not data.startswith(b"%PDF-"):
            raise HttpError(415, "Only PDF files are accepted")
        sha = hashlib.sha256(data).hexdigest()
        os.makedirs(self.app.paths.uploads, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.app.paths.uploads, suffix=".part")
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
            reason = probe.refuse_reason(tmp)
            if reason:
                raise HttpError(422, reason)
            os.replace(tmp, os.path.join(self.app.paths.uploads, sha + ".pdf"))
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
        if not store.add_upload(sha, entity_id, name, person["name"]):
            raise HttpError(409, "This file is already there")
        self.app.audit()
        self.json(201, self._state(store, person))


def _no_constant(name: str) -> None:
    raise ValueError(name)  # NaN and Infinity are not JSON


ROUTES = [(m, re.compile(p), a) for m, p, a in (
    ("GET", r"\A/(index\.html|app\.css|engine\.js|app\.js|dm-sans\.woff2|)\Z", Handler.asset),
    ("GET", r"\A/healthz\Z", Handler.health), ("GET", r"\A/readyz\Z", Handler.ready),
    ("POST", r"\A/api/login\Z", Handler.login), ("POST", r"\A/api/logout\Z", Handler.logout),
    ("GET", r"\A/api/state\Z", Handler.state), ("POST", r"\A/api/command\Z", Handler.command_route),
    ("POST", r"\A/api/audit\Z", Handler.audit_route), ("POST", r"\A/api/upload\Z", Handler.upload),
    ("GET", r"\A/api/documents/(D[0-9a-f]{11})/page\Z", Handler.page),
    ("GET", r"\A/api/documents/(D[0-9a-f]{11})/file\Z", Handler.original),
    ("GET", r"\A/api/activity\.csv\Z", Handler.activity),
    ("GET", r"\A/api/packs/(P-\d{1,12})\.zip\Z", Handler.pack_route),
)]
WITH_QUERY = (Handler.state, Handler.upload)


class Server(ThreadingHTTPServer):
    daemon_threads = False  # finish the requests in progress before exiting
    request_queue_size = 64


def make_server(app: App, host: str, port: int) -> Server:
    handler = type("BoundHandler", (Handler,), {"app": app})
    server = Server((host, port), handler)
    bound = server.server_address[1]
    app.hosts |= {"%s:%d" % (h, bound) for h in ("127.0.0.1", "localhost")}
    return server


def serve(app: App, host: str, port: int) -> None:
    import signal

    server = make_server(app, host, port)

    def finish(_sig: int, _frame: Any) -> None:
        app.stop.set()
        threading.Thread(target=server.shutdown).start()
    signal.signal(signal.SIGTERM, finish)
    signal.signal(signal.SIGINT, finish)
    worker = threading.Thread(target=app.background, daemon=True)
    worker.start()
    print("Compliance Desk on http://%s:%d" % (host, server.server_address[1]), flush=True)
    server.serve_forever()
    server.server_close()
    worker.join(timeout=20)
