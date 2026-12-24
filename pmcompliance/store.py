"""SQLite state: decisions, approval queue, audit log, people and sessions.

What people decided is one JSON document (`desk.state`) with its drafts in `queue`. A command
runs inside a single write transaction: load, apply the pure function in desk.py, save, append to
the audit log. Two people acting at once are serialised, and the second one is told what changed.

Nothing leaves the machine unless a person approved it; `send` refuses everything else. Sending
is claimed first (approved -> sending) in one conditional UPDATE, so two senders never pick up
the same item. The outbox record carries the idempotency key; after a crash `recover_sends`
looks the key up there to decide whether the item went out or goes back to approved.

Audit entries are hash chained: each one includes the hash of the one before it, so an edited or
removed entry breaks `verify_log`.
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import date, datetime, timezone
from typing import Callable, Dict, Iterable, Iterator, List, Optional, Set

from . import desk, pii

SCHEMA = """
CREATE TABLE IF NOT EXISTS queue (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    idem_key     TEXT NOT NULL UNIQUE,
    kind         TEXT NOT NULL,
    channel      TEXT NOT NULL,
    entity_id    TEXT NOT NULL,
    entity_name  TEXT NOT NULL,
    doc_type     TEXT,
    recipient    TEXT,
    subject      TEXT NOT NULL,
    body         TEXT NOT NULL,
    payload      TEXT,
    status       TEXT NOT NULL DEFAULT 'pending',
    created_at   TEXT NOT NULL,
    decided_by   TEXT,
    decided_at   TEXT,
    sent_at      TEXT,
    claimed_at   TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         TEXT NOT NULL,
    actor      TEXT NOT NULL,
    event      TEXT NOT NULL,
    entity_id  TEXT,
    detail     TEXT,
    hash       TEXT
);
CREATE TABLE IF NOT EXISTS doc_status (
    entity_id  TEXT NOT NULL,
    doc_type   TEXT NOT NULL,
    status     TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (entity_id, doc_type)
);
CREATE TABLE IF NOT EXISTS dispatch (
    entity_id  TEXT PRIMARY KEY,
    paused     INTEGER NOT NULL,
    reason     TEXT,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS desk (
    id      INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL,
    base    TEXT,
    state   TEXT
);
CREATE TABLE IF NOT EXISTS pages (doc_id TEXT PRIMARY KEY, page TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS extractions (key TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, actor TEXT, digest TEXT, result TEXT, ts TEXT);
CREATE TABLE IF NOT EXISTS uploads (
    sha256 TEXT, entity_id TEXT, name TEXT, by TEXT, at TEXT, PRIMARY KEY (sha256, entity_id)
);
CREATE TABLE IF NOT EXISTS users (
    email TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, password TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, email TEXT NOT NULL, csrf TEXT NOT NULL, expires_at INTEGER NOT NULL
);
"""
ROW_KEYS = ("id", "idem_key", "kind", "channel", "entity_id", "entity_name", "doc_type", "recipient",
            "subject", "body", "status", "created_at", "decided_by", "decided_at", "sent_at")


class NotApproved(Exception):
    pass


class Conflict(ValueError):
    """Someone else decided the item first."""


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_ts(value: Optional[str]) -> Optional[datetime]:
    try:
        return datetime.strptime(value or "", "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return None


class Store:
    def __init__(self, path: str, clock: Optional[Callable[[], str]] = None) -> None:
        self.now = clock or _now
        if path != ":memory:":
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        # Autocommit: every write goes through tx(), which opens and closes the transaction.
        self.conn = sqlite3.connect(path, timeout=10, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        if path != ":memory:":
            self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript(SCHEMA)
        for table, column in (("queue", "claimed_at"), ("audit_log", "hash")):  # older databases
            have = {r["name"] for r in self.conn.execute("PRAGMA table_info(%s)" % table)}
            if column not in have:
                self.conn.execute("ALTER TABLE %s ADD COLUMN %s TEXT" % (table, column))

    def close(self) -> None:
        self.conn.close()

    @contextmanager
    def tx(self) -> Iterator[None]:
        """One write transaction; joins the current one when nested."""
        if self.conn.in_transaction:
            yield
            return
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        self.conn.execute("COMMIT")

    def stamp(self) -> str:
        """Now, on the desk's own date when the audit was run for a fixed day."""
        row = self.conn.execute("SELECT json_extract(state, '$.clock') AS clock FROM desk").fetchone()
        now = self.now()
        return row["clock"] + now[10:] if row and row["clock"] else now

    # ------------------------------------------------------------- audit log
    def log(self, actor: str, event: str, entity_id: Optional[str], detail: str,
            ts: Optional[str] = None) -> None:
        with self.tx():
            last = self.conn.execute("SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1").fetchone()
            entry = (ts or self.stamp(), pii.mask(actor), event, entity_id, pii.mask(detail))
            self.conn.execute(
                "INSERT INTO audit_log (ts, actor, event, entity_id, detail, hash) VALUES (?,?,?,?,?,?)",
                entry + (_chain(last["hash"] if last else None, entry),))

    def audit(self, limit: int = 200) -> List[sqlite3.Row]:
        return list(self.conn.execute(
            "SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", (limit,)))

    def verify_log(self) -> Optional[int]:
        """Id of the first entry that does not match the chain, or None when all do."""
        previous, expected = None, None
        for r in self.conn.execute("SELECT * FROM audit_log ORDER BY id"):
            entry = (r["ts"], r["actor"], r["event"], r["entity_id"], r["detail"])
            if r["hash"] is None and previous is None:
                expected = r["id"] + 1
                continue  # written before entries were chained
            if r["hash"] != _chain(previous, entry) or (expected and r["id"] != expected):
                return int(r["id"])
            previous, expected = r["hash"], r["id"] + 1
        seq = self.conn.execute("SELECT seq FROM sqlite_sequence WHERE name='audit_log'").fetchone()
        if seq and expected and seq["seq"] != expected - 1:
            return expected  # entries were cut off the end
        return None

    # ---------------------------------------------------------- status track
    def record_status(self, entity_id: str, doc_type: str, status: str) -> Optional[str]:
        """Store the status; log and return the previous one if it changed."""
        with self.tx():
            row = self.conn.execute("SELECT status FROM doc_status WHERE entity_id=? AND doc_type=?",
                                    (entity_id, doc_type)).fetchone()
            previous = row["status"] if row else None
            if previous == status:
                return None
            self.conn.execute(
                "INSERT OR REPLACE INTO doc_status (entity_id, doc_type, status, updated_at) "
                "VALUES (?,?,?,?)", (entity_id, doc_type, status, self.stamp()))
            self.log("audit", "status_change", entity_id,
                     "%s, %s, was %s" % (_words(desk.DOC_LABEL.get(doc_type, doc_type)), _words(status), _words(previous or "new")))
        return previous or "new"

    def set_dispatch(self, entity_id: str, paused: bool, reason: str) -> bool:
        with self.tx():
            row = self.conn.execute("SELECT paused FROM dispatch WHERE entity_id=?",
                                    (entity_id,)).fetchone()
            if row is not None and bool(row["paused"]) == paused:
                return False
            if row is None and not paused:
                return False
            self.conn.execute("INSERT OR REPLACE INTO dispatch VALUES (?,?,?,?)",
                              (entity_id, int(paused), reason, self.stamp()))
            self.log("audit", "dispatch_paused" if paused else "dispatch_resumed", entity_id, reason)
        return True

    def dispatch_paused(self, entity_id: str) -> bool:
        row = self.conn.execute("SELECT paused FROM dispatch WHERE entity_id=?",
                                (entity_id,)).fetchone()
        return bool(row and row["paused"])

    # ------------------------------------------------------------------ desk
    def desk(self, with_log: int = 0) -> Optional[dict]:
        """{"version", "base", "state"} as last saved, or None before the first audit."""
        row = self.conn.execute("SELECT * FROM desk WHERE id=1").fetchone()
        if row is None or row["base"] is None:
            return None
        state = json.loads(row["state"])
        state["queue"] = [dict({k: q[k] for k in ROW_KEYS}, payload=json.loads(q["payload"] or "{}"))
                          for q in self.items()]
        state["log"] = [{k: a[k] for k in ("ts", "actor", "event", "entity_id", "detail")}
                        for a in reversed(self.audit(with_log))] if with_log else []
        return {"version": row["version"], "base": json.loads(row["base"]), "state": state}

    def _save_desk(self, version: int, base: dict, state: dict) -> None:
        before = {q["id"]: q for q in self.items()}
        for r in state["queue"]:
            payload = json.dumps(pii.mask_all(r["payload"]), sort_keys=True)
            old = before.get(r["id"])
            if old is None:
                self.conn.execute(
                    "INSERT INTO queue (%s, payload) VALUES (%s)"
                    % (", ".join(ROW_KEYS), ",".join("?" * (len(ROW_KEYS) + 1))),
                    [r[k] for k in ROW_KEYS] + [payload])
            elif any(old[k] != r[k] for k in ROW_KEYS) or old["payload"] != payload:
                self.conn.execute(
                    "UPDATE queue SET %s, payload=? WHERE id=?"
                    % ", ".join("%s=?" % k for k in ROW_KEYS[1:]),
                    [r[k] for k in ROW_KEYS[1:]] + [payload, r["id"]])
        for e in state["log"]:
            self.log(e["actor"], e["event"], e["entity_id"], e["detail"], ts=e["ts"])
        kept = {k: v for k, v in state.items() if k not in ("queue", "log")}
        self.conn.execute("INSERT OR REPLACE INTO desk (id, version, base, state) VALUES (1,?,?,?)",
                          (version, json.dumps(pii.mask_all(base), sort_keys=True),
                           json.dumps(kept, sort_keys=True)))

    def context(self, state: dict) -> Dict[str, str]:
        now = self.now()
        if state.get("clock"):  # demo: a fixed date with the real time of day
            return {"today": state["clock"], "now": state["clock"] + now[10:]}
        return {"today": date.today().isoformat(), "now": now}

    def save_audit(self, base: dict, rulesets: List[dict], today: str, fixed: bool,
                   started: Optional[str] = None) -> List[int]:
        """Store what the audit read and bring the drafts in step. Returns new draft ids.
        `started` is the desk's date when the audit began; if it moved since, the newer one stays."""
        with self.tx():
            saved = self.desk()
            state = saved["state"] if saved else desk.new_state(rulesets)
            if fixed and started and state["clock"] and state["clock"] != started:
                today = state["clock"]
            state["clock"] = today if fixed else None
            ctx = {"today": today, "now": today + self.now()[10:] if fixed else self.now()}
            created = desk.sync(base, state, ctx)
            self._save_desk(saved["version"] + 1 if saved else 1, base, state)
        return created

    def command(self, user: dict, name: str, payload: dict, command_id: Optional[str] = None) -> dict:
        """Run one desk command atomically. The same `command_id` twice runs once."""
        digest = hashlib.sha256(json.dumps([user["name"], name, payload], sort_keys=True)
                                .encode("utf-8")).hexdigest()
        with self.tx():
            if command_id:
                seen = self.conn.execute("SELECT * FROM commands WHERE id=?", (command_id,)).fetchone()
                if seen:
                    if seen["digest"] != digest:
                        raise desk.Refused("conflict", "This request id was used for something else")
                    return json.loads(seen["result"])
            saved = self.desk()
            if saved is None:
                raise desk.Refused("invalid", "Run the audit first")
            base, state = saved["base"], saved["state"]
            result = desk.apply(base, state, self.context(state), user, name, payload)
            self._save_desk(saved["version"] + 1, base, state)
            if command_id:
                self.conn.execute("INSERT INTO commands VALUES (?,?,?,?,?)",
                                  (command_id, user["name"], digest, json.dumps(result), self.stamp()))
        return result

    def ran(self, command_id: str) -> bool:
        return self.conn.execute("SELECT 1 FROM commands WHERE id=?", (command_id,)).fetchone() is not None

    # ------------------------------------------------------------- documents
    def extraction(self, key: str) -> Optional[dict]:
        row = self.conn.execute("SELECT data FROM extractions WHERE key=?", (key,)).fetchone()
        return json.loads(row["data"]) if row else None

    def save_extraction(self, key: str, data: dict) -> None:
        with self.tx():
            self.conn.execute("INSERT OR REPLACE INTO extractions VALUES (?,?)",
                              (key, json.dumps(data, sort_keys=True)))

    def page(self, doc_id: str) -> Optional[list]:
        row = self.conn.execute("SELECT page FROM pages WHERE doc_id=?", (doc_id,)).fetchone()
        return json.loads(row["page"]) if row else None

    def save_page(self, doc_id: str, pages: list) -> None:
        with self.tx():
            self.conn.execute("INSERT OR REPLACE INTO pages VALUES (?,?)",
                              (doc_id, json.dumps(pages, sort_keys=True)))

    def uploads(self) -> List[sqlite3.Row]:
        return list(self.conn.execute("SELECT * FROM uploads ORDER BY at, sha256"))

    def add_upload(self, sha256: str, entity_id: str, name: str, by: str) -> bool:
        with self.tx():
            cur = self.conn.execute("INSERT OR IGNORE INTO uploads VALUES (?,?,?,?,?)",
                                    (sha256, entity_id, name, by, self.stamp()))
            if cur.rowcount:
                self.log(by, "uploaded", entity_id, name)
        return bool(cur.rowcount)

    # ----------------------------------------------------------------- queue
    def enqueue(self, idem_key: str, kind: str, channel: str, entity_id: str, entity_name: str,
                doc_type: Optional[str], recipient: Optional[str], subject: str, body: str,
                payload: Optional[dict] = None) -> Optional[int]:
        """Insert unless the idempotency key exists. Returns the new id or None."""
        with self.tx():
            cur = self.conn.execute(
                "INSERT OR IGNORE INTO queue (idem_key, kind, channel, entity_id, entity_name, "
                "doc_type, recipient, subject, body, payload, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (idem_key, kind, channel, entity_id, entity_name, doc_type, recipient,
                 pii.mask(subject), pii.mask(body),
                 json.dumps(pii.mask_all(payload or {}), sort_keys=True), self.stamp()))
            if cur.rowcount == 0:
                return None
            new = int(cur.lastrowid or 0)
            self.log("audit", "queued", entity_id, "%s #%d: %s" % (kind, new, subject))
        return new

    def items(self, status: Optional[str] = None) -> List[sqlite3.Row]:
        if status:
            return list(self.conn.execute("SELECT * FROM queue WHERE status=? ORDER BY id",
                                          (status,)))
        return list(self.conn.execute("SELECT * FROM queue ORDER BY id"))

    def get(self, item_id: int) -> sqlite3.Row:
        row = self.conn.execute("SELECT * FROM queue WHERE id=?", (item_id,)).fetchone()
        if row is None:
            raise KeyError("no queue item %d" % item_id)
        return row

    def decide(self, item_id: int, approver: str, approve: bool = True) -> None:
        if not approver or not approver.strip():
            raise ValueError("an approval needs the approver's name")
        row = self.get(item_id)
        status = "approved" if approve else "rejected"
        with self.tx():
            cur = self.conn.execute("UPDATE queue SET status=?, decided_by=?, decided_at=? "
                                    "WHERE id=? AND status='pending'",
                                    (status, approver.strip(), self.stamp(), item_id))
            if cur.rowcount:
                self.log(approver, status, row["entity_id"],
                         "%s #%d: %s" % (row["kind"], item_id, row["subject"]))
                return
        raise Conflict("item %d is %s, not pending" % (item_id, self.get(item_id)["status"]))

    def send(self, item_ids: Iterable[int], outbox_path: str, actor: str = "sender") -> Dict[str, list]:
        """Hand approved items to the (stub) sender. Unapproved items are refused."""
        sent, refused = [], []
        for item_id in item_ids:
            claim = self.conn.execute("UPDATE queue SET status='sending', claimed_at=? "
                                      "WHERE id=? AND status='approved'", (self.stamp(), item_id))
            row = self.get(item_id)
            if claim.rowcount == 0:
                refused.append(item_id)
                self.log(actor, "send_refused", row["entity_id"],
                         "#%d is %s; only approved items can be sent" % (item_id, row["status"]))
                continue
            try:
                _stub_send(outbox_path, row)
            except OSError as exc:
                with self.tx():
                    self.conn.execute("UPDATE queue SET status='approved', claimed_at=NULL WHERE id=?",
                                      (item_id,))
                    self.log(actor, "send_failed", row["entity_id"],
                             "#%d: %s" % (item_id, type(exc).__name__))
                raise
            with self.tx():
                self.conn.execute("UPDATE queue SET status='sent', sent_at=? WHERE id=?",
                                  (self.stamp(), item_id))
                self.log(actor, "sent", row["entity_id"], "#%d to %s" % (item_id, row["recipient"] or row["channel"]))
            sent.append(item_id)
        if refused and not sent:
            raise NotApproved("refused %s: not approved" % ", ".join("#%d" % i for i in refused))
        return {"sent": sent, "refused": refused}

    def recover_sends(self, outbox_path: str, older_than_seconds: int = 300) -> Dict[str, list]:
        """Settle items a crashed sender left in `sending`."""
        now = _parse_ts(self.stamp())
        delivered = _outbox_keys(outbox_path)
        result: Dict[str, list] = {"sent": [], "requeued": []}
        for row in self.items("sending"):
            claimed = _parse_ts(row["claimed_at"])
            if claimed and now and (now - claimed).total_seconds() < older_than_seconds:
                continue  # may still be in flight
            done = row["idem_key"] in delivered
            with self.tx():
                cur = self.conn.execute(
                    "UPDATE queue SET status=?, sent_at=?, claimed_at=NULL "
                    "WHERE id=? AND status='sending' AND claimed_at IS ?",
                    ("sent" if done else "approved", self.stamp() if done else None, row["id"],
                     row["claimed_at"]))
                if cur.rowcount:
                    result["sent" if done else "requeued"].append(row["id"])
                    self.log("sender", "send_recovered", row["entity_id"],
                             "#%d %s" % (row["id"], "had gone out" if done else "back to approved"))
        return result


def _words(name: str) -> str:
    return name.replace("_", " ")


def _chain(previous: Optional[str], entry: tuple) -> str:
    return hashlib.sha256(json.dumps([previous or ""] + list(entry), ensure_ascii=True)
                          .encode("utf-8")).hexdigest()


def _outbox_keys(outbox_path: str) -> Set[str]:
    keys: Set[str] = set()
    if os.path.exists(outbox_path):
        with open(outbox_path, encoding="utf-8") as fh:
            for line in fh:
                try:
                    keys.add(json.loads(line)["idem_key"])
                except (ValueError, KeyError, TypeError):
                    continue  # a line cut short by a crash was never a complete send
    return keys


def _stub_send(outbox_path: str, row: sqlite3.Row) -> None:
    """The only 'sender'. It writes to a file; nothing goes over the network."""
    os.makedirs(os.path.dirname(os.path.abspath(outbox_path)), exist_ok=True)
    record = {k: row[k] for k in ("id", "idem_key", "kind", "channel", "entity_id", "recipient",
                                  "subject", "body", "decided_by")}
    record["payload"] = json.loads(row["payload"] or "{}")
    line = json.dumps(record, sort_keys=True) + "\n"
    with open(outbox_path, "ab+") as fh:
        if fh.tell():
            fh.seek(-1, os.SEEK_END)
            if fh.read(1) != b"\n":  # a crash cut the previous line short
                line = "\n" + line
        fh.write(line.encode("utf-8"))
        fh.flush()
        os.fsync(fh.fileno())
