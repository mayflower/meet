# Production Operations, Hardening & Disaster Recovery (mAIstack meet)

This runbook covers day-2 operations for self-hosted **mAIstack meet** deployments on Kubernetes ([`charts/meet`](../charts/meet)) and Docker Compose ([`docker-compose.yml`](../docker-compose.yml)).

---

## 1. Installing & Verifying Signed Releases

Official container images and the Helm chart are published to GHCR with **Sigstore Cosign** keyless signatures, **SLSA Build Provenance**, and **CycloneDX SBOM** attestations:

```sh
# Install directly from the signed OCI Helm chart
helm upgrade --install meet oci://ghcr.io/mayflower/charts/meet \
  --version 0.2.0 \
  --namespace meet --create-namespace \
  -f values.prod.yaml
```

See [`SECURITY.md`](../SECURITY.md#verifying-published-artifacts-sigstore-cosign-slsa--cyclonedx-sboms) for `cosign verify` and `gh attestation verify` commands.

---

## 2. Zero-Egress & Air-Gapped Isolation (`NetworkPolicy`)

`charts/meet` ships built-in Kubernetes `NetworkPolicy` manifests in [`charts/meet/templates/networkpolicies.yaml`](../charts/meet/templates/networkpolicies.yaml) (`networkPolicies.enabled: true` by default):

- **`meet-asr` (`meet-asr-ingress`):** Accepts ingress **only** from `meet-meeting` on port `8000`. Once ASR model weights are cached on the PVC (`asr.cache.enabled: true` or pre-baked into an internal registry mirror), you can attach an additional egress-deny `NetworkPolicy` to `app: meet-asr` to enforce **zero external internet access** for all speech recognition.
- **`meet-postgres` & `meet-rustfs`:** Accept ingress **only** from `meet-meeting` (ports `5432` and `9000`).
- **`meet-worker` (`meet-worker-isolation`):** Zero ingress; egress allowed **only** to DNS (`kube-system:53`), `meet-meeting:8000`, and public conference endpoints (`0.0.0.0/0` explicitly excluding `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` cloud metadata, and `127.0.0.0/8`).
- **`meet-meeting`:** Only needs external egress if you enable Google/M365 OAuth2 calendar sync, external OIDC discovery, or external SMTP/IMAP. For fully internal deployments (local OIDC + internal Ollama + internal SMTP), restrict `meet-meeting` egress strictly to your internal CIDRs.

> [!TIP]
> Pin `asr.modelRevision` (`MEET_ASR_MODEL_REVISION`) to an immutable Hugging Face commit SHA when pre-populating the model cache so air-gapped restarts never require upstream resolution.

---

## 3. Backup & Restore

### PostgreSQL (System of Record)
PostgreSQL holds recordings, transcripts, summaries, calendar connections (encrypted OAuth tokens), templates, and RAG chunks.

```sh
# Logical backup (custom format, safe while running)
kubectl -n meet exec statefulset/meet-postgres -- \
  pg_dump -U meet -Fc meet > "meet-pg-$(date -u +%Y%m%dT%H%M%SZ).dump"

# Restore into a fresh database before starting meet-meeting
kubectl -n meet exec -i statefulset/meet-postgres -- \
  pg_restore -U meet -d meet --clean --if-exists < meet-pg-YYYYMMDDTHHMMSSZ.dump
```

### S3 / RustFS (Audio Chunks & Screen-Share Keyframes)
- Raw audio chunks expire automatically after **24 hours** (`MEET_AUDIO_RETENTION_HOURS=24`) and are transient; backing up raw audio is typically unnecessary (and undesirable under data minimization).
- Screen-share keyframes live under `keyframes/<recording_id>/...` for `MEET_TRANSCRIPT_RETENTION_DAYS` (default 30 days). Include this prefix in object-storage replication/snapshots if slide visuals are part of your RPO.

---

## 4. Safe Upgrades & Database Migrations

mAIstack meet runs Alembic migrations cleanly and enforces a single migration head in CI (`make qa`).

1. **Snapshot PostgreSQL** before upgrading across minor versions.
2. **Drain active recordings** (optional, recommended for major upgrades): check `GET /metrics` (`meet_active_attempts == 0`) or wait for active worker Jobs to finish.
3. **Roll out the new chart/image:**
   ```sh
   helm upgrade meet oci://ghcr.io/mayflower/charts/meet --version <new-version> -n meet -f values.prod.yaml
   kubectl -n meet rollout status deployment/meet-meeting --timeout=180s
   ```
4. **Verify health:** `GET /health/live`, `GET /health/ready` (verifies PostgreSQL `SELECT 1` + S3 bucket head), and `GET /metrics`.

---

## 5. Secret & Key Rotation

| Secret / Variable | Impact of Rotation | Recommended Procedure |
| :--- | :--- | :--- |
| **`MEET_API_TOKEN`** | Operator API auth & `meet-read-…` HMAC derivation; falls back to encrypting calendar OAuth tokens **only** if `MEET_ENCRYPTION_KEY` is unset. | Always configure a dedicated `MEET_ENCRYPTION_KEY` so rotating `MEET_API_TOKEN` does not invalidate stored OAuth calendar tokens. Update secret and restart `meet-meeting`. |
| **`MEET_ENCRYPTION_KEY`** | Encrypts Google/M365 OAuth2 refresh tokens in `calendar_connections`. | Rotating invalidates existing encrypted refresh tokens — users simply click **Reconnect** once in `/ui#view=calendar` (no recordings or transcripts are affected). |
| **`MEET_ASR_TOKEN`** | Shared bearer token between `meet-meeting` and `meet-asr`. | Rotate in both `meet-asr` and `meet-meeting` secrets and roll both deployments. |
| **OIDC / Calendar OAuth Client Secrets** | Used for PKCE token exchange & calendar refresh. | Rotate at IdP (Google / Entra ID), update Kubernetes Secret, roll `meet-meeting`. |

---

## 6. Monitoring & Alerting (`/metrics`)

`GET /metrics` (authenticated via `Authorization: Bearer <MEET_API_TOKEN>`) exports Prometheus gauges including:

- `meet_recordings_total{provider,participation,processing}` — detect spikes in `processing="failed"` or provider-specific join regressions.
- `meet_active_attempts` — track concurrent worker Job load.
- `meet_asr_jobs_total{status}` — alert if `pending` grows continuously (ASR backlog/GPU saturation) or `failed` increases.
- `meet_stored_audio_bytes` / `meet_stored_keyframes` — verify `retention_pass` keeps storage bounded.
- `meet_mail_deliveries_total{status}` / `meet_mail_delivery_recipients_total{status}` — alert on `failed` or `delivery_unknown` email deliveries.
