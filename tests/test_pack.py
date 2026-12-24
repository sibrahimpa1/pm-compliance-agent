"""Audit pack and audit log: what is in, what stays out, and what a change to them shows."""
import csv
import hashlib
import io
import json
import re
import zipfile

import pytest

from conftest import AS_OF
from pmcompliance import desk, pack
from pmcompliance.pipeline import run_audit
from pmcompliance.store import Store

MANAGER = {"name": "Dana Whitfield", "role": "manager"}


@pytest.fixture
def store(paths):
    s = Store(paths.db)
    run_audit(paths, s, as_of=AS_OF)
    yield s
    s.close()


def unzip(data):
    z = zipfile.ZipFile(io.BytesIO(data))
    return {n: z.read(n) for n in z.namelist()}


def test_pack_holds_the_evidence_and_withholds_tax_and_bank_forms(store, paths):
    files = unzip(pack.build(store, paths, "P-306"))
    manifest = json.loads(files.pop("manifest.json"))
    assert manifest["files"] == {n: hashlib.sha256(b).hexdigest() for n, b in files.items()}
    assert manifest["log_head"] == store.audit(1)[0]["hash"]
    assert any(n.startswith("documents/V-103_coi") for n in files)
    assert not any(re.search("w9|direct_deposit|agreement", n) for n in files)
    listed = list(csv.DictReader(io.StringIO(files["documents.csv"].decode())))
    assert {r["In pack"] for r in listed if r["Document"] == "W-9"} == {"Withheld"}
    assert pack.build(store, paths, "P-306") == pack.build(store, paths, "P-306")


def test_a_formula_or_markup_typed_as_a_reason_stays_text(store, paths):
    prop = "P-306"
    job = next(j for j in store.desk()["base"]["jobs"] if j["property_id"] == prop and not j["done"])
    codes = [g["code"] for g in desk.decide(store.desk()["base"], store.desk()["state"],
             store.context(store.desk()["state"]), dict(job))["gaps"]]
    store.command(MANAGER, "override", {"job_id": job["id"], "codes": codes, "reason": "emergency", "hours": 1,
                  "note": '=HYPERLINK("http://x","y")<script>alert(1)</script>'})
    files = unzip(pack.build(store, paths, prop))
    row = next(csv.DictReader(io.StringIO(files["overrides.csv"].decode())))
    assert row["Note"].startswith("'=HYPERLINK")
    assert b"<script" not in files["index.html"] and b"&lt;script&gt;" in files["index.html"]


def test_a_file_changed_on_disk_is_not_exported(store, paths, tmp_path):
    import shutil
    shutil.copytree(paths.data, str(tmp_path / "data"))
    paths.data = str(tmp_path / "data")
    with open(tmp_path / "data" / "docs" / "V-103" / "coi.pdf", "ab") as fh:
        fh.write(b"\n")
    with pytest.raises(desk.Refused, match="changed since"):
        pack.build(store, paths, "P-306")


@pytest.mark.parametrize("sql", [
    "UPDATE audit_log SET detail='nothing' WHERE id=5", "DELETE FROM audit_log WHERE id=5",
    "DELETE FROM audit_log WHERE id=1", "DELETE FROM audit_log WHERE id=(SELECT max(id) FROM audit_log)",
    "UPDATE audit_log SET actor='Alex' WHERE id=5"])
def test_a_changed_log_is_noticed(store, sql):
    assert store.verify_log() is None
    store.conn.execute(sql)
    assert store.verify_log() is not None


def test_a_refused_command_changes_nothing(store):
    before = store.desk(with_log=1000)
    with pytest.raises(desk.Refused):
        store.command(MANAGER, "approve", {"ids": [store.items("pending")[-1]["id"], 9999]})
    assert store.desk(with_log=1000) == before
