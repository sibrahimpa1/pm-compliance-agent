"""People, passwords and sessions. Passwords are PBKDF2 hashes; sessions are stored as a hash of
the cookie, so a copy of the database signs nobody in."""
from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import threading
import time
from typing import Callable, Dict, List, Optional

from .desk import ROLES
from .store import Store

ITERATIONS = 600_000
SESSION_SECONDS = 12 * 3600
MIN_PASSWORD = 12
_EMAIL = re.compile(r"\A[^@\s]{1,64}@[^@\s]{1,190}\Z")


def hash_password(password: str, iterations: int = ITERATIONS) -> str:
    salt = secrets.token_bytes(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return "pbkdf2$%d$%s$%s" % (iterations, salt.hex(), key.hex())


def check_password(password: str, stored: str) -> bool:
    _kind, iterations, salt, key = stored.split("$")
    got = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt), int(iterations))
    return hmac.compare_digest(got.hex(), key)


_NOBODY = hash_password(secrets.token_hex(16))  # unknown addresses cost the same time as known ones


def add_user(store: Store, email: str, name: str, role: str, password: str,
             iterations: int = ITERATIONS) -> None:
    email = email.strip().lower()
    if not _EMAIL.match(email):
        raise ValueError("not an email address")
    if role not in ROLES:
        raise ValueError("role must be one of %s" % ", ".join(ROLES))
    if len(password) < MIN_PASSWORD:
        raise ValueError("a password needs at least %d characters" % MIN_PASSWORD)
    if not name.strip():
        raise ValueError("a name is needed: it goes on every decision")
    hashed = hash_password(password, iterations)
    with store.tx():
        store.conn.execute("INSERT OR REPLACE INTO users (email, name, role, password, active) "
                           "VALUES (?,?,?,?,1)", (email, name.strip(), role, hashed))
        store.conn.execute("DELETE FROM sessions WHERE email=?", (email,))
        store.log("admin", "user_saved", None, "%s as %s" % (email, role))


def disable_user(store: Store, email: str) -> bool:
    with store.tx():
        cur = store.conn.execute("UPDATE users SET active=0 WHERE email=?", (email.strip().lower(),))
        store.conn.execute("DELETE FROM sessions WHERE email=?", (email.strip().lower(),))
        if cur.rowcount:
            store.log("admin", "user_disabled", None, email)
    return bool(cur.rowcount)


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def sign_in(store: Store, email: str, password: str, now: Optional[float] = None) -> Optional[Dict[str, str]]:
    """{"token", "csrf"} for a new session, or None."""
    now = time.time() if now is None else now
    email = email.strip().lower()
    row = store.conn.execute("SELECT * FROM users WHERE email=? AND active=1", (email,)).fetchone()
    ok = check_password(password[:1024], row["password"] if row else _NOBODY)
    if not ok or row is None:
        return None
    token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(24)
    with store.tx():
        store.conn.execute("DELETE FROM sessions WHERE expires_at<=?", (int(now),))
        store.conn.execute("INSERT INTO sessions VALUES (?,?,?,?)",
                           (_digest(token), email, csrf, int(now) + SESSION_SECONDS))
        store.log(row["name"], "signed_in", None, email)
    return {"token": token, "csrf": csrf}


def who(store: Store, token: str, now: Optional[float] = None) -> Optional[Dict[str, str]]:
    now = time.time() if now is None else now
    row = store.conn.execute(
        "SELECT u.email, u.name, u.role, s.csrf FROM sessions s JOIN users u ON u.email=s.email "
        "WHERE s.token=? AND s.expires_at>? AND u.active=1", (_digest(token), int(now))).fetchone()
    return dict(row) if row else None


def sign_out(store: Store, token: str) -> None:
    with store.tx():
        store.conn.execute("DELETE FROM sessions WHERE token=?", (_digest(token),))


class Throttle:
    """Counts failures per key; after `limit` of them inside `window` seconds the key waits."""

    def __init__(self, limit: int = 5, window: float = 900, clock: Callable[[], float] = time.monotonic) -> None:
        self.limit, self.window, self.clock = limit, window, clock
        self._failed: Dict[str, List[float]] = {}
        self._lock = threading.Lock()

    def blocked(self, key: str) -> bool:
        with self._lock:
            now = self.clock()
            for k in [k for k, v in self._failed.items() if now - v[-1] > self.window]:
                del self._failed[k]
            return len([t for t in self._failed.get(key, []) if now - t <= self.window]) >= self.limit

    def failed(self, key: str) -> None:
        with self._lock:
            self._failed[key] = self._failed.get(key, [])[-self.limit:] + [self.clock()]

    def clear(self, key: str) -> None:
        with self._lock:
            self._failed.pop(key, None)
