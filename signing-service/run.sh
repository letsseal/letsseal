#!/usr/bin/env bash
# Start the signing service. Keep it bound to localhost — it holds signing keys.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
# Load local secrets (LETSSEAL_SERVICE_TOKEN, LETSSEAL_P12_PASS) if present.
[[ -f .env ]] && set -a && . ./.env && set +a
[[ ! -L .venv ]] || { echo "Managed runtime: use the release procedure" >&2; exit 1; }
[[ -d .venv ]] || python3 -m venv .venv

# Install from the LOCK, not requirements.txt.
#
# requirements.txt pins 8 direct dependencies and nothing transitive, so
# installing from it means the process that holds the CA and signing keys can
# pick up a different dependency tree on any restart, with no review and no
# record of what changed. requirements.lock is the full, frozen set. Regenerate
# it deliberately (see the header inside that file) rather than letting a restart
# do it silently.
#
[[ -f requirements.lock ]] || { echo "requirements.lock is required" >&2; exit 1; }
python3 check_requirements_sync.py
./.venv/bin/pip install -q pip==26.2.1
./.venv/bin/pip install -q --no-deps -r requirements.lock
./.venv/bin/pip check

exec ./.venv/bin/uvicorn main:app --host 127.0.0.1 --port "${PORT:-8081}"
