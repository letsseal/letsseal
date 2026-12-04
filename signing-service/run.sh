#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
[[ -f .env ]] && set -a && . ./.env && set +a
[[ ! -L .venv ]] || { echo "Managed runtime: use the release procedure" >&2; exit 1; }
[[ -d .venv ]] || python3 -m venv .venv

[[ -f requirements.lock ]] || { echo "requirements.lock is required" >&2; exit 1; }
python3 check_requirements_sync.py
./.venv/bin/pip install -q pip==26.2.1
./.venv/bin/pip install -q --no-deps -r requirements.lock
./.venv/bin/pip check

exec ./.venv/bin/uvicorn main:app --host 127.0.0.1 --port "${PORT:-8081}"
