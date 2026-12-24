"""The web app from the outside: who may do what, and what a hostile request gets."""
import http.client
import io
import json
import os
import threading
import zipfile

import pytest

from conftest import AS_OF, ROOT
from pmcompliance import auth, desk
from pmcompliance.pipeline import run_audit
from pmcompliance.server import App, make_server
from pmcompliance.store import Store

PASSWORD = "correct horse 9"


@pytest.fixture
def web(paths):
    store = Store(paths.db)
    run_audit(paths, store, as_of=AS_OF)
    for name, role in (("Dana", "manager"), ("Alex", "coordinator"), ("Kim", "viewer")):
        auth.add_user(store, name.lower() + "@desk.example.com", name, role, PASSWORD, iterations=1000)
    app = App(paths, [], fixed_day=AS_OF, send_delay=0)
    server = make_server(app, "127.0.0.1", 0)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    yield Web(app, server.server_address[1], store)
    server.shutdown()
    server.server_close()
    store.close()
    thread.join()


class Web:
    def __init__(self, app, port, store):
        self.app, self.port, self.store, self.n = app, port, store, 0

    def ask(self, method, path, body=None, who=None, **headers):
        h = {"Host": "127.0.0.1:%d" % self.port}
        if who:
            h.update({"Cookie": "cd_session=" + who["token"], "X-CSRF-Token": who["csrf"]})
        if isinstance(body, (dict, list)):
            body, h["Content-Type"] = json.dumps(body), "application/json"
        h.update({k.replace("_", "-"): v for k, v in headers.items() if v is not None})
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        c.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        if body is not None and "Content-Length" not in h:
            h["Content-Length"] = str(len(body))
        for k, v in h.items():
            c.putheader(k, v)
        c.endheaders()
        if body:
            c.send(body.encode() if isinstance(body, str) else body)
        r = c.getresponse()
        r.data = r.read()
        c.close()
        return r

    def login(self, name):
        r = self.ask("POST", "/api/login", {"email": name + "@desk.example.com", "password": PASSWORD})
        assert r.status == 200, r.data
        cookie = r.getheader("Set-Cookie")
        assert "HttpOnly" in cookie and "SameSite=Strict" in cookie
        token = cookie.split(";")[0].split("=", 1)[1]
        me = json.loads(self.ask("GET", "/api/state", who={"token": token, "csrf": ""}).data)
        return {"token": token, "csrf": me["csrf"]}

    def do(self, who, name, payload, cid=None):
        self.n += 1
        return self.ask("POST", "/api/command", {"id": cid or "test-id-%04d" % self.n, "name": name,
                                                "payload": payload}, who=who)

    def doc(self, **match):
        docs = self.store.desk()["base"]["docs"]
        return next(d for d in docs if all(d[k] == v for k, v in match.items()))


def test_nothing_but_the_shell_is_public(web):
    for path in ("/api/state", "/api/documents/D00000000000/page", "/api/packs/P-306.zip"):
        assert web.ask("GET", path).status == 401
        assert web.ask("GET", path, who={"token": "guess", "csrf": "x"}).status == 401
    for path in ("/api/command", "/api/audit", "/api/upload?entity=V-101"):
        assert web.ask("POST", path, {}).status == 401
    assert web.ask("GET", "/").status == 200 and web.ask("GET", "/healthz").status == 200
    for path in ("/../store.py", "/state.db", "/app.js/../../store.py", "/%2e%2e/store.py", "/.env"):
        assert web.ask("GET", path).status == 404


def test_roles_are_checked_on_the_server(web):
    kim, alex, dana = web.login("kim"), web.login("alex"), web.login("dana")
    assert web.do(kim, "release", {"job_ids": ["W-511"]}).status == 403
    assert web.ask("GET", "/api/packs/P-306.zip", who=kim).status == 403
    assert web.ask("POST", "/api/audit", {}, who=kim).status == 403
    assert web.do(alex, "override", {}).status == 403
    assert web.do(alex, "publish_rules", {}).status == 403
    assert web.do(alex, "release", {"job_ids": ["W-511"]}).status == 200
    assert web.do(dana, "override", {"job_id": "W-504"}).status == 409


def test_tax_forms_open_for_a_manager_only_and_leave_a_trace(web):
    alex, dana = web.login("alex"), web.login("dana")
    w9 = web.doc(entity_id="V-101", doc_type="w9")
    url = "/api/documents/%s/file" % w9["id"]
    assert web.ask("GET", url, who=alex).status == 403
    r = web.ask("GET", url, who=dana)
    assert r.status == 200 and r.data.startswith(b"%PDF") and "attachment" in r.getheader("Content-Disposition")
    assert any(a["event"] == "original_opened" and a["actor"] == "Dana" for a in web.store.audit(5))
    # A scan that a person identified as a W-9 is protected from then on.
    scan = web.doc(file="scan_0042.pdf")
    assert json.loads(web.ask("GET", "/api/documents/%s/page" % scan["id"], who=alex).data)[0]["image"]
    web.do(alex, "review_doc", {"doc_id": scan["id"], "doc_type": "w9",
                                "values": {"name_ok": True, "tin": True, "signature": True}})
    page = json.loads(web.ask("GET", "/api/documents/%s/page" % scan["id"], who=alex).data)[0]
    assert page["image"] is None and page["withheld"]
    assert web.ask("GET", "/api/documents/%s/file" % scan["id"], who=alex).status == 403


def test_other_sites_cannot_act_for_a_signed_in_person(web):
    dana = web.login("dana")
    body = {"id": "test-id-csrf", "name": "release", "payload": {"job_ids": ["W-511"]}}
    assert web.ask("POST", "/api/command", body, who=dict(dana, csrf="")).status == 403
    assert web.ask("POST", "/api/command", body, who=dana, Origin="https://evil.example").status == 403
    assert web.ask("POST", "/api/command", body, who=dana, Origin="null").status == 403
    assert web.ask("GET", "/api/state", who=dana, Host="evil.example").status == 421  # DNS rebinding
    assert web.ask("POST", "/api/command", json.dumps(body), who=dana, Content_Type="text/plain").status == 415
    assert web.store.desk()["state"]["released"] == {}
    assert web.ask("POST", "/api/command", body, who=dana,
                   Origin="http://127.0.0.1:%d" % web.port).status == 200


def test_the_same_command_twice_runs_once(web):
    alex = web.login("alex")
    p = {"job_ids": ["W-511"]}
    first, second = web.do(alex, "release", p, "retry-0001"), web.do(alex, "release", p, "retry-0001")
    assert first.status == second.status == 200
    assert json.loads(first.data)["result"] == json.loads(second.data)["result"]
    assert sum(a["event"] == "released" for a in web.store.audit(500)) == 1
    assert web.do(alex, "release", {"job_ids": ["W-512"]}, "retry-0001").status == 409


def test_two_people_deciding_at_once_get_one_decision(web):
    people = [web.login("alex"), web.login("dana")] * 4
    scan = web.doc(file="scan_0042.pdf")
    out = []
    threads = [threading.Thread(target=lambda w=w, n=n: out.append(web.ask("POST", "/api/command", {
        "id": "race-%04d" % n, "name": "reject_doc",
        "payload": {"doc_id": scan["id"], "reason": "not legible"}}, who=w).status))
        for n, w in enumerate(people)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sorted(out) == [200] + [409] * 7
    assert web.store.verify_log() is None


def test_sign_in_waits_after_repeated_failures_and_sessions_end(web):
    bad = {"email": "dana@desk.example.com", "password": "wrong"}
    assert [web.ask("POST", "/api/login", bad).status for _ in range(6)] == [401] * 5 + [429]
    good = {"email": "dana@desk.example.com", "password": PASSWORD}
    assert web.ask("POST", "/api/login", good).status == 429
    unknown = web.ask("POST", "/api/login", {"email": "nobody@desk.example.com", "password": "wrong"})
    assert json.loads(unknown.data) == {"error": "The email or password is wrong"}
    alex = web.login("alex")
    assert alex["token"] not in json.dumps([list(r) for r in web.store.conn.execute("SELECT * FROM sessions")])
    assert auth.who(web.store, alex["token"], now=4e9) is None
    assert web.ask("POST", "/api/logout", {}, who=alex).status == 200
    assert web.ask("GET", "/api/state", who=alex).status == 401
    kim = web.login("kim")
    auth.disable_user(web.store, "kim@desk.example.com")
    assert web.ask("GET", "/api/state", who=kim).status == 401


def test_bad_bodies_get_a_plain_error(web):
    dana = web.login("dana")
    for body in ("{", "[]", '{"id": "aaaaaaaa", "name": "release", "payload": NaN}', "[" * 100000):
        r = web.ask("POST", "/api/command", body, who=dana, Content_Type="application/json")
        assert r.status == 400, body[:20]
    assert web.ask("POST", "/api/command", "", who=dana, Content_Type="application/json",
                   Content_Length="99999999").status == 413
    assert web.ask("POST", "/api/command", None, who=dana, Content_Type="application/json").status == 411
    for name in ("__proto__", "constructor", "advance\n", ""):
        assert web.do(dana, name, {}).status == 400


def test_errors_do_not_leak(web, monkeypatch, capfd):
    dana = web.login("dana")

    def boom(*_a, **_k):
        raise RuntimeError("secret path /srv/data")
    monkeypatch.setattr(Store, "page", boom)
    r = web.ask("GET", "/api/documents/%s/page" % web.doc(file="scan_0042.pdf")["id"], who=dana)
    assert r.status == 500 and b"secret" not in r.data and b"reference" in r.data
    assert dana["token"] not in capfd.readouterr().err


def test_security_headers(web):
    r = web.ask("GET", "/")
    csp = r.getheader("Content-Security-Policy")
    assert "default-src 'none'" in csp and "unsafe" not in csp and "frame-ancestors 'none'" in csp
    assert r.getheader("X-Content-Type-Options") == "nosniff" and r.getheader("Cache-Control") == "no-store"
    assert b"<script>" not in r.data and b"<style" not in r.data
    assert "Python" not in (r.getheader("Server") or "")


def upload(web, who, data, entity="V-108", name="renewal.pdf"):
    return web.ask("POST", "/api/upload?entity=%s&name=%s" % (entity, name), data, who=who,
                   Content_Type="application/pdf")


def test_uploads(web):
    alex, kim = web.login("alex"), web.login("kim")
    with open(os.path.join(ROOT, "data", "docs", "V-101", "trade_license.pdf"), "rb") as fh:
        pdf = fh.read() + b"\n% another copy\n"
    assert upload(web, kim, pdf).status == 403
    assert upload(web, alex, b"<html>").status == 415
    assert upload(web, alex, b"%PDF-1.4 broken").status == 422
    assert upload(web, alex, pdf, entity="../../etc").status == 400
    assert upload(web, alex, pdf, entity="V-999").status == 400
    r = upload(web, alex, pdf, name="..%2F..%2Fevil%22.pdf")
    assert r.status == 201, r.data
    assert upload(web, alex, pdf).status == 409
    stored = os.listdir(web.app.paths.uploads)
    assert len(stored) == 1 and stored[0][:-4].isalnum()
    doc = next(d for d in json.loads(r.data)["base"]["docs"] if d["path"].startswith("uploads/"))
    assert doc["entity_id"] == "V-108" and "/" not in doc["file"] and '"' not in doc["file"]
    assert doc["doc_type"] == "unknown"  # nothing recorded for this file: a person says what it is


def test_pack_over_http(web):
    alex = web.login("alex")
    r = web.ask("GET", "/api/packs/P-306.zip", who=alex)
    names = zipfile.ZipFile(io.BytesIO(r.data)).namelist()
    assert r.status == 200 and "manifest.json" in names
    assert web.ask("GET", "/api/packs/P-999.zip", who=alex).status == 400


def test_approved_messages_go_out_once_and_can_be_undone_before(web):
    alex = web.login("alex")
    rows = [r["id"] for r in web.store.items("pending") if r["channel"] == "email"]
    web.do(alex, "approve", {"ids": rows[:2]})
    web.app.send_delay = 3600
    web.app.deliver()
    assert not web.store.items("sent")
    assert web.do(alex, "reopen_draft", {"ids": [rows[1]]}).status == 200
    web.app.send_delay = 0
    web.app.deliver()
    web.app.deliver()
    assert [r["id"] for r in web.store.items("sent")] == [rows[0]]
    with open(web.app.paths.outbox) as fh:
        assert len(fh.readlines()) == 1


def test_readiness_is_not_health(paths):
    server = make_server(App(paths, []), "127.0.0.1", 0)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        w = Web(None, server.server_address[1], None)
        assert w.ask("GET", "/healthz").status == 200 and w.ask("GET", "/readyz").status == 503
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_state_is_not_sent_again_when_nothing_changed(web):
    dana = web.login("dana")
    r = web.ask("GET", "/api/state", who=dana)
    assert web.ask("GET", "/api/state", who=dana, If_None_Match=r.getheader("ETag")).status == 304
    web.do(dana, "release", {"job_ids": ["W-511"]})
    assert web.ask("GET", "/api/state", who=dana, If_None_Match=r.getheader("ETag")).status == 200
    assert desk.ROLES[json.loads(r.data)["user"]["role"]] == 2
