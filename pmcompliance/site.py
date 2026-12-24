"""Build the static demo in site/ (index.html + data.json).

The page is one self-contained file: styles, font, scripts and data inline and no CDN, so it works
from file:// and from GitHub Pages. It runs the same engine as the server version; what
you decide stays in your browser. Every string passed through the PII mask first.

    python -m pmcompliance.site      # runs the offline demo, then writes site/
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from typing import Optional

from . import pack
from .pipeline import AuditRun, Paths
from .store import Store

WEB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")


def asset(name: str) -> str:
    with open(os.path.join(WEB, name), encoding="utf-8") as fh:
        return fh.read()


def font() -> bytes:
    with open(os.path.join(WEB, "dm-sans.woff2"), "rb") as fh:
        return fh.read()


def served_asset(name: str) -> str:
    """An asset as the server sends it: separate files, no inline code."""
    if name != "index.html":
        return asset(name)
    return (asset(name).replace("<!--HEAD-->", '<link rel="stylesheet" href="app.css">')
            .replace("<!--BODY-->", '<script src="engine.js"></script><script src="app.js"></script>'))


def site_data(run: AuditRun, store: Store, paths: Paths) -> dict:
    saved = store.desk(with_log=2000)
    assert saved is not None
    base, state = saved["base"], saved["state"]
    base = dict(base, notes=base["notes"] + [n for n in run.notes if n not in base["notes"]])
    files = {}
    for d in base["docs"]:  # originals only for the types an audit pack may contain
        if d["doc_type"] in ("coi", "trade_license", "landlord_insurance", "hoa_rules"):
            files[d["id"]] = base64.b64encode(pack.read_original(paths, d)).decode("ascii")
    key = hashlib.sha256(json.dumps([base, state], sort_keys=True).encode("utf-8")).hexdigest()[:16]
    return {"base": base, "state": state, "key": key, "pages": {d["id"]: store.page(d["id"]) or [] for d in base["docs"]},
            "files": files, "as_of": run.as_of.isoformat(),
            "people": [{"name": "Dana Whitfield", "role": "manager"},
                       {"name": "Alex Moreno", "role": "coordinator"}, {"name": "Kim Park", "role": "viewer"}]}


def _hash(code: str) -> str:
    return "'sha256-%s'" % base64.b64encode(hashlib.sha256(code.encode("utf-8")).digest()).decode("ascii")


def write_site(run: AuditRun, store: Store, site_dir: str, paths: Optional[Paths] = None) -> str:
    paths = paths or Paths()
    os.makedirs(site_dir, exist_ok=True)
    data = site_data(run, store, paths)
    with open(os.path.join(site_dir, "data.json"), "w", encoding="utf-8") as fh:
        json.dump({k: data[k] for k in ("as_of", "base", "state")}, fh, indent=1, sort_keys=True)
        fh.write("\n")
    # "<" never appears inside the JSON block, so no value can close it or open a comment.
    embedded = json.dumps(data, sort_keys=True, separators=(",", ":")).replace("<", "\\u003c")
    css = asset("app.css").replace(
        "url(dm-sans.woff2)", "url(data:font/woff2;base64,%s)" % base64.b64encode(font()).decode("ascii"))
    scripts = [asset("engine.js"), asset("app.js")]
    csp = ("default-src 'none'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; "
           "style-src %s; script-src %s" % (_hash(css), " ".join(_hash(s) for s in scripts)))
    head = '<meta http-equiv="Content-Security-Policy" content="%s"><style>%s</style>' % (csp, css)
    body = '<script id="data" type="application/json">%s</script>%s' % (
        embedded, "".join("<script>%s</script>" % s for s in scripts))
    page = asset("index.html").replace("<!--HEAD-->", head).replace("<!--BODY-->", body)
    path = os.path.join(site_dir, "index.html")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(page)
    open(os.path.join(site_dir, ".nojekyll"), "w").close()  # GitHub Pages: serve files as they are
    return path


def main() -> int:
    from .demo import main as demo_main
    return demo_main([])


if __name__ == "__main__":
    raise SystemExit(main())
