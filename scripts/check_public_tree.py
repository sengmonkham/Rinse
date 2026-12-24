#!/usr/bin/env python3
"""Fail if private scoring code is tracked in the public repository.

The private score-fusion engine lives in the gitignored `private/` directory
and is injected into hosted Space builds by `scripts/build_space_package.py`.
This guard is intentionally cheap: run it before publishing.

Usage:
    .venv/bin/python scripts/check_public_tree.py
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BAD_EXACT = {"forensics/voter.py"}
BAD_PREFIXES = ("private/",)


def main() -> int:
    try:
        out = subprocess.check_output(
            ["git", "ls-files"], cwd=ROOT, text=True, stderr=subprocess.PIPE
        )
    except Exception as e:  # noqa: BLE001
        print(f"cannot inspect git index: {e}")
        return 1
    tracked = out.splitlines()
    bad = [
        p for p in tracked
        if p in BAD_EXACT or any(p.startswith(prefix) for prefix in BAD_PREFIXES)
    ]
    if bad:
        print("ERROR: private scoring code is tracked in the public repo:")
        for p in bad:
            print(f"  {p}")
        print("Remove it from the index with: git rm --cached <path>")
        return 1
    print("OK: no private scoring files are tracked")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
