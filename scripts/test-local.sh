#!/bin/sh
# Runs the full lint + PostgreSQL/S3 integration + worker test suite locally
# using disposable Docker containers — no Kubernetes cluster required.
# Pass --python-only to run only the Python pytest suite (used by pre-push when
# backend files changed).
set -eu
cd "$(dirname "$0")/.."

PYTHON_ONLY=0
if [ "${1:-}" = "--python-only" ]; then
  PYTHON_ONLY=1
fi

PG_CONTAINER="meet-test-pg-$$"
S3_CONTAINER="meet-test-s3-$$"

cleanup() {
  docker rm -f "$PG_CONTAINER" "$S3_CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

docker run --detach --rm --name "$PG_CONTAINER" \
  --publish 127.0.0.1::5432 \
  --env POSTGRES_USER=meet_test \
  --env POSTGRES_PASSWORD=fixture-postgres-password \
  --env POSTGRES_DB=meet_test \
  postgres:17.12-bookworm >/dev/null

docker run --detach --rm --name "$S3_CONTAINER" \
  --publish 127.0.0.1::9000 \
  --env RUSTFS_ACCESS_KEY=fixture-s3-user \
  --env RUSTFS_SECRET_KEY=fixture-s3-password \
  --env RUSTFS_OBS_LOG_DIRECTORY= \
  rustfs/rustfs:1.0.6 /data >/dev/null

PG_PORT="$(docker port "$PG_CONTAINER" 5432/tcp | head -n 1 | awk -F: '{print $NF}')"
S3_PORT="$(docker port "$S3_CONTAINER" 9000/tcp | head -n 1 | awk -F: '{print $NF}')"

i=0
until docker exec "$PG_CONTAINER" pg_isready -U meet_test -d meet_test >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -lt 30 ] || { echo "PostgreSQL fixture failed to start" >&2; exit 1; }
  sleep 1
done

curl --fail --silent --retry 30 --retry-delay 1 --retry-all-errors \
  "http://127.0.0.1:${S3_PORT}/health/ready" >/dev/null

export MEET_TEST_DATABASE_URL="postgresql+psycopg://meet_test:fixture-postgres-password@127.0.0.1:${PG_PORT}/meet_test"
export MEET_TEST_S3_ENDPOINT="http://127.0.0.1:${S3_PORT}"
export MEET_S3_ACCESS_KEY="fixture-s3-user"
export MEET_S3_SECRET_KEY="fixture-s3-password"

if [ "${PYTHON_ONLY}" -eq 1 ]; then
  uv run --directory services/meeting pytest --cov=meet --cov-report=xml:coverage.xml
else
  make lint
  uv run --directory services/meeting pytest --cov=meet --cov-report=xml:coverage.xml
  PIPEWIRE_REMOTE=nonexistent PULSE_SERVER=none npm --prefix worker test
fi
