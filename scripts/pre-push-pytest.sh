#!/usr/bin/env bash
# Pre-push gate: run the PostgreSQL/RustFS Python integration test suite
# whenever backend files under services/meeting/ or services/asr/ changed
# compared to the upstream branch (or origin/main).
#
# Set MEET_SKIP_PREPUSH_PYTEST=1 only for an explicit emergency bypass.
set -euo pipefail

if [[ "${MEET_SKIP_PREPUSH_PYTEST:-0}" == "1" ]]; then
  echo "Skipping pre-push pytest (MEET_SKIP_PREPUSH_PYTEST=1)."
  exit 0
fi

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT_DIR}"

BASE_REF=""
if git rev-parse --verify --quiet '@{u}' >/dev/null 2>&1; then
  BASE_REF='@{u}'
elif git rev-parse --verify --quiet 'origin/main' >/dev/null 2>&1; then
  BASE_REF='origin/main'
fi

if [[ -n "${BASE_REF}" ]]; then
  CHANGED="$(git diff --name-only "${BASE_REF}..HEAD" -- services/meeting services/asr || true)"
else
  CHANGED="$(git diff --name-only HEAD~1..HEAD -- services/meeting services/asr 2>/dev/null || echo "all")"
fi

if [[ -z "${CHANGED}" ]]; then
  echo "No backend changes since ${BASE_REF:-HEAD~1}; skipping pre-push pytest."
  exit 0
fi

echo "Backend files changed; running PostgreSQL/RustFS pytest suite before push..."
exec "${ROOT_DIR}/scripts/test-local.sh" --python-only
