#!/usr/bin/env python3
"""
Assert requirements.txt and requirements.lock agree on every direct dependency.

Two files describe this service's dependencies and they serve different jobs:

  requirements.txt   the direct dependencies, as a human states them
  requirements.lock  every dependency including transitives, fully pinned

CI and deploy.sh both install from the LOCK, because the process that holds the
CA and signing keys should not pick up a different dependency tree on a restart.
That is correct, and it has a sharp edge: a bump applied only to
requirements.txt changes nothing that ever runs. Dependabot updates exactly that
file and cannot regenerate a `pip freeze` lock, so a dependency PR would go green
having tested the OLD pins, merge, and quietly do nothing while the two files
drifted apart.

This turns that silence into a failure. Run it from signing-service/:

    python3 check_requirements_sync.py

Exit 0 when they agree, 1 when they do not, with the command to fix it.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TXT = HERE / "requirements.txt"
LOCK = HERE / "requirements.lock"

PIN = re.compile(r"^\s*([A-Za-z0-9._-]+)\s*(?:\[[^\]]*\])?\s*==\s*([0-9][A-Za-z0-9.!+_-]*)\s*$")


def parse(path: Path) -> tuple[dict[str, str], list[str]]:
    pins: dict[str, str] = {}
    errors: list[str] = []
    for line_number, line in enumerate(path.read_text().splitlines(), 1):
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        m = PIN.match(line)
        if not m:
            errors.append(f"{path.name}:{line_number}: requirement is not exactly pinned")
            continue
        name = re.sub(r"[-_.]+", "-", m.group(1).lower())
        if name in pins:
            errors.append(f"{path.name}:{line_number}: duplicate requirement {name}")
            continue
        pins[name] = m.group(2)
    if not pins:
        errors.append(f"{path.name}: dependency inventory is empty")
    return pins, errors


def main() -> int:
    if not TXT.exists() or not LOCK.exists():
        print("both requirements.txt and requirements.lock must exist", file=sys.stderr)
        return 1

    direct, direct_errors = parse(TXT)
    locked, lock_errors = parse(LOCK)
    if direct_errors or lock_errors:
        for error in direct_errors + lock_errors:
            print(error, file=sys.stderr)
        return 1

    missing = sorted(n for n in direct if n not in locked)
    differing = sorted(
        (n, direct[n], locked[n]) for n in direct if n in locked and direct[n] != locked[n]
    )

    if not missing and not differing:
        print(f"requirements.txt and requirements.lock agree on all {len(direct)} direct dependencies.")
        return 0

    print("requirements.txt and requirements.lock DISAGREE.\n", file=sys.stderr)
    for name, want, got in differing:
        print(f"  {name}: requirements.txt asks for {want}, the lock pins {got}", file=sys.stderr)
    for name in missing:
        print(f"  {name}: in requirements.txt, absent from the lock", file=sys.stderr)

    print(
        "\nThe lock is what CI and deploy.sh actually install, so the version in\n"
        "requirements.txt is not the one that runs. Regenerate the lock in a clean\n"
        "environment and commit it alongside the change:\n\n"
        "    cd signing-service\n"
        "    rm -rf .venv && python3 -m venv .venv\n"
        "    ./.venv/bin/pip install -q -r requirements.txt\n"
        "    ./.venv/bin/pip freeze > requirements.lock\n",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
