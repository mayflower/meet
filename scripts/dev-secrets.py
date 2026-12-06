#!/usr/bin/env python3
"""Initialize persistent developer Kubernetes Secrets without writing cleartext passwords."""

import hashlib
import json
import os
import secrets
import subprocess
from pathlib import Path


def parse_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        values[key.strip()] = val.strip().strip("'\"")
    return values


def ensure_secret(base: list[str], name: str, data: dict[str, str]) -> None:
    existing = subprocess.run(
        [*base, "get", "secret", name, "--ignore-not-found", "-o", "name"],
        check=True,
        capture_output=True,
        text=True,
    )
    if existing.stdout.strip():
        return
    manifest = {
        "apiVersion": "v1",
        "kind": "Secret",
        "metadata": {"name": name},
        "type": "Opaque",
        "stringData": data,
    }
    subprocess.run([*base, "apply", "-f", "-"], input=json.dumps(manifest).encode(), check=True)


namespace = os.environ["MEET_NAMESPACE"]
kube_context = os.environ.get("MEET_KUBE_CONTEXT", "").strip()
if not kube_context:
    kube_context = subprocess.run(
        ["kubectl", "config", "current-context"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()

base = ["kubectl", "--context", kube_context, "--namespace", namespace, "--request-timeout=10s"]

# Persistent core secrets: honor optional user-provided .dev/*.env files, otherwise generate
# directly into Kubernetes Secrets (never writing cleartext passwords to disk).
runtime_vals = parse_env_file(Path(".dev/runtime.env"))
pg_password = runtime_vals.get("POSTGRES_PASSWORD") or secrets.token_urlsafe(32)
db_url = runtime_vals.get("MEET_DATABASE_URL", "")
if "@postgres:" in db_url:
    db_url = db_url.replace("@postgres:", "@meet-postgres:", 1)
if not db_url:
    db_url = f"postgresql+psycopg://meet:{pg_password}@meet-postgres:5432/meet"
ensure_secret(
    base,
    "meet-bundled-postgres",
    {"POSTGRES_USER": "meet", "POSTGRES_DB": "meet", "POSTGRES_PASSWORD": pg_password},
)
ensure_secret(
    base,
    "meet-runtime",
    {
        "MEET_DATABASE_URL": db_url,
        "MEET_API_TOKEN": runtime_vals.get("MEET_API_TOKEN") or secrets.token_urlsafe(32),
        "MEET_ENCRYPTION_KEY": runtime_vals.get("MEET_ENCRYPTION_KEY")
        or secrets.token_urlsafe(32),
    },
)

asr_vals = parse_env_file(Path(".dev/asr.env"))
ensure_secret(
    base,
    "meet-asr",
    {
        "MEET_ASR_URL": asr_vals.get("MEET_ASR_URL") or "http://meet-asr:8000",
        "MEET_ASR_TOKEN": asr_vals.get("MEET_ASR_TOKEN") or secrets.token_urlsafe(32),
    },
)

storage_vals = parse_env_file(Path(".dev/storage.env"))
ensure_secret(
    base,
    "meet-storage",
    {
        "MEET_S3_ENDPOINT": storage_vals.get("MEET_S3_ENDPOINT")
        or "http://meet-rustfs:9000",
        "MEET_S3_ACCESS_KEY": storage_vals.get("MEET_S3_ACCESS_KEY") or "meet-dev",
        "MEET_S3_SECRET_KEY": storage_vals.get("MEET_S3_SECRET_KEY")
        or secrets.token_urlsafe(32),
    },
)

# Optional provider & mail secrets (always synced from ignored .dev/*.env when present).
for supplied_file, secret_name in (
    (Path(".dev/webex.env"), "meet-webex"),
    (Path(".dev/mail.env"), "meet-mail"),
    (Path(".dev/meet.env"), "meet-google-meet"),
    (Path(".dev/teams.env"), "meet-teams"),
    (Path(".dev/zoom.env"), "meet-zoom"),
):
    if not supplied_file.exists():
        continue
    file_digest = hashlib.sha256(supplied_file.read_bytes()).hexdigest()
    if secret_name == "meet-webex":
        existing_webex = subprocess.run(
            [*base, "get", "secret", secret_name, "--ignore-not-found", "-o", "json"],
            check=True,
            capture_output=True,
            text=True,
        )
        if (
            existing_webex.stdout.strip()
            and (
                json.loads(existing_webex.stdout).get("metadata", {}).get("annotations") or {}
            ).get("meet/credential-file-sha256")
            == file_digest
        ):
            continue  # Preserve token rotation when the seed file is unchanged.
    generated = subprocess.run(
        [
            *base,
            "create",
            "secret",
            "generic",
            secret_name,
            f"--from-env-file={supplied_file}",
            "--dry-run=client",
            "-o",
            "json",
        ],
        check=True,
        capture_output=True,
    )
    body = json.loads(generated.stdout)
    if secret_name == "meet-webex":
        body["metadata"]["annotations"] = {
            "meet/credential-file-sha256": file_digest,
            "meet/refresh-state": None,
        }
    subprocess.run([*base, "apply", "-f", "-"], input=json.dumps(body).encode(), check=True)

browser_state = Path(".dev/meet-storage-state.json")
if browser_state.exists():
    meet_vals = parse_env_file(Path(".dev/meet.env"))
    meet_secret_name = meet_vals.get("MEET_MEET_STORAGE_STATE_SECRET") or "meet-google-meet-browser"
    generated = subprocess.run(
        [
            *base,
            "create",
            "secret",
            "generic",
            meet_secret_name,
            f"--from-file=storage-state.json={browser_state}",
            "--dry-run=client",
            "-o",
            "json",
        ],
        check=True,
        capture_output=True,
    )
    subprocess.run([*base, "apply", "-f", "-"], input=generated.stdout, check=True)
