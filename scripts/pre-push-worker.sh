#!/usr/bin/env bash
# Pre-push gate: build worker bundles and run the full worker unit + native
# Chromium browser fixture suites (matching .github/workflows/checks.yml)
# whenever files under worker/ changed compared to the upstream branch.
#
# Set MEET_SKIP_PREPUSH_WORKER=1 only for an explicit emergency bypass.
set -euo pipefail

if [[ "${MEET_SKIP_PREPUSH_WORKER:-0}" == "1" ]]; then
  echo "Skipping pre-push worker browser suite (MEET_SKIP_PREPUSH_WORKER=1)."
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
  CHANGED="$(git diff --name-only "${BASE_REF}..HEAD" -- worker || true)"
else
  CHANGED="$(git diff --name-only HEAD~1..HEAD -- worker 2>/dev/null || echo "all")"
fi

if [[ -z "${CHANGED}" ]]; then
  echo "No worker changes since ${BASE_REF:-HEAD~1}; skipping pre-push worker browser suite."
  exit 0
fi

echo "Worker files changed; building bundles and running full worker unit + browser fixtures before push..."
# Isolate headless Chromium WebAudio from desktop PipeWire/PulseAudio suspended sinks.
export PIPEWIRE_REMOTE=nonexistent
export PULSE_SERVER=none
npm --prefix worker run build
npm --prefix worker test
npm --prefix worker run test:audio
npm --prefix worker run test:meet
