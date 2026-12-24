"""Fuzzy matching between the name on a document and the name on the record."""
from __future__ import annotations

import re
import unicodedata
from difflib import SequenceMatcher

# Legal-form and filler words that should not decide a match.
_NOISE = {
    "llc", "l.l.c", "inc", "incorporated", "co", "company", "corp", "corporation", "ltd",
    "lp", "llp", "pllc", "the", "and", "dba", "of",
}


_PLAIN = str.maketrans({"đ": "d", "ł": "l", "ø": "o", "æ": "ae", "œ": "oe", "þ": "th", "ı": "i"})


def _fold(name: str) -> str:
    """Lower case without accents, so "Žarko" and "Zarko" are one name. Other scripts are kept."""
    s = unicodedata.normalize("NFKD", (name or "").casefold())
    return unicodedata.normalize("NFC", "".join(c for c in s if not unicodedata.combining(c))).translate(_PLAIN)


def normalize(name: str) -> str:
    s = _fold(name).replace("&", " and ")
    s = re.sub(r"(?<=\b[a-z])\.(?=[a-z]\b)", "", s)  # H.V.A.C -> hvac
    s = re.sub(r"[^\w ]+|_", " ", s)
    words = [w for w in s.split() if w not in _NOISE]
    return " ".join(words)


def similarity(a: str, b: str) -> float:
    na, nb = normalize(a), normalize(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    seq = SequenceMatcher(None, na, nb).ratio()
    ta, tb = set(na.split()), set(nb.split())
    jacc = len(ta & tb) / len(ta | tb)
    return round(max(seq, (seq + jacc) / 2), 3)


_FORMS = {"llc": "llc", "pllc": "llc", "inc": "corp", "incorporated": "corp", "corp": "corp",
          "corporation": "corp", "lp": "lp", "llp": "lp"}


def legal_form(name: str) -> str:
    """'llc', 'corp', 'lp' or '' when the name does not say ("Co." says nothing)."""
    words = re.sub(r"[^\w ]+|_", " ", re.sub(r"\.(?=[a-z]\b)", "", _fold(name))).split()
    forms = [_FORMS[w] for w in words if w in _FORMS]
    return forms[-1] if forms else ""


def _differ(a: str, b: str) -> bool:
    """The words that are not shared are really different: "14" and "16", "North" and "South".
    A spelling slip or an extra word does not count."""
    wa, wb = normalize(a).split(), normalize(b).split()
    only_a, only_b = [w for w in wa if w not in wb], [w for w in wb if w not in wa]
    if any(c.isdigit() for w in only_a + only_b for c in w):
        return True
    return bool(only_a and only_b) and SequenceMatcher(None, "".join(only_a), "".join(only_b)).ratio() < 0.75


def match(a: str, b: str, accept: float = 0.9, review: float = 0.75) -> str:
    """Return 'match', 'review' (close but not certain) or 'mismatch'."""
    score = similarity(a, b)
    fa, fb = legal_form(a), legal_form(b)
    if score >= accept and fa and fb and fa != fb:
        return "review"  # "Acme LLC" and "Acme Inc." are two different companies
    if score >= accept:
        return "review" if _differ(a, b) else "match"
    if score >= review:
        return "review"
    return "mismatch"
