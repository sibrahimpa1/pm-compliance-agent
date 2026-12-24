"""Open an uploaded PDF in a throwaway process, so a hostile file can only hurt that process.

    python -m pmcompliance.probe FILE      exit code 0: readable, 3: refused (reason on stdout)
"""
from __future__ import annotations

import subprocess
import sys
from typing import Optional

MAX_PAGES = 50


def _limit() -> None:
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_CPU, (15, 15))
        if sys.platform.startswith("linux"):
            resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
    except (ImportError, ValueError, OSError):
        pass  # the caller's timeout still applies


def main(path: str) -> int:
    from . import pageview
    from pypdf import PdfReader

    _limit()
    reader = PdfReader(path)
    if reader.is_encrypted:
        print("The file is password protected")
        return 3
    if not 1 <= len(reader.pages) <= MAX_PAGES:
        print("The file needs 1 to %d pages" % MAX_PAGES)
        return 3
    pageview.render(path)
    return 0


def refuse_reason(path: str, timeout: float = 20) -> Optional[str]:
    """None when the file can be processed safely, else a sentence for the person uploading."""
    try:
        done = subprocess.run([sys.executable, "-m", "pmcompliance.probe", path], timeout=timeout,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        return "The file takes too long to open"
    if done.returncode == 3:
        return done.stdout.decode("utf-8", "replace").strip()[:200]
    return None if done.returncode == 0 else "This is not a readable PDF"


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1]))
