#!/bin/sh
# Startet meet im lokalen Prozess-Modus (MEET_CONTROLLER_BACKEND=local)
# ohne Kubernetes-Cluster; Worker-Prozesse laufen als isolierte Node.js-Subprozesse.
set -eu

export MEET_CONTROLLER_BACKEND="${MEET_CONTROLLER_BACKEND:-local}"
export MEET_ENABLE_CONTROLLER="${MEET_ENABLE_CONTROLLER:-true}"
export MEET_LOCAL_WORKER_DIR="${MEET_LOCAL_WORKER_DIR:-$(pwd)/worker}"
export MEET_SDK_DIRECTORY="${MEET_SDK_DIRECTORY:-$(pwd)/worker/dist}"
export MEET_SITE_DIRECTORY="${MEET_SITE_DIRECTORY:-$(pwd)/site}"
export MEET_API_URL="${MEET_API_URL:-http://127.0.0.1:34601/}"
export MEET_SDK_PAGE_URL="${MEET_SDK_PAGE_URL:-http://127.0.0.1:34601/sdk/}"
export MEET_ENABLE_GOOGLE_MEET="${MEET_ENABLE_GOOGLE_MEET:-true}"
export MEET_ENABLE_TEAMS="${MEET_ENABLE_TEAMS:-true}"
export MEET_ENABLE_ZOOM="${MEET_ENABLE_ZOOM:-true}"
export MEET_ENABLE_WEBEX_BROWSER="${MEET_ENABLE_WEBEX_BROWSER:-true}"

npm --prefix worker run build
uv run --directory services/meeting alembic upgrade head
exec uv run --directory services/meeting uvicorn meet.app:app --host 127.0.0.1 --port "${MEET_PORT:-34601}"
