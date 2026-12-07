# Security Policy — mAIstack meet

**mAIstack meet** joins confidential meetings, processes real-time audio streams, and handles OAuth2 / OIDC credentials. We treat security reports with the highest priority.

## Supported Versions

| Version | Supported |
| --- | --- |
| `main` / latest `0.2.x` release | Yes |
| `0.1.x` | Security fixes via upgrade to `0.2.x` |

## Reporting a Vulnerability

**Please do NOT open a public GitHub issue for suspected security vulnerabilities.**

Instead, please report vulnerabilities privately via **GitHub Private Vulnerability Reporting**:

- **[Report a vulnerability privately on GitHub](https://github.com/mayflower/meet/security/advisories/new)**

Please include:
1. Affected component (`services/meeting`, `services/asr`, `worker`, `charts/meet`, or `docker-compose.yml`).
2. Reproduction steps or proof-of-concept request/payload.
3. Impact assessment (e.g., cross-tenant data access, token leakage, SSRF, container escape).

We aim to acknowledge reports within **2 business days** and coordinate a fix and advisory before public disclosure.

## Security Architecture Highlights

- **Ephemeral Worker Isolation**: Every recording attempt runs in a dedicated, short-lived Kubernetes `Job` or unprivileged Docker container (`CapDrop: ALL`, `no-new-privileges`, scoped single-attempt bootstrap credential).
- **Restricted Docker Control Plane**: In Docker Compose deployments, the `meeting` service runs as non-root (`10001`) without `/var/run/docker.sock` mounted; container lifecycle calls are mediated through `docker-socket-proxy` with `PRIVILEGED=0`, `VOLUMES=0`, and `EXEC=0`.
- **Scoped Read-Only Protocol Tokens**: Shared protocol links (`meet-read-…`) are HMAC-SHA256 bound to a single `recording_id` + per-recording rotatable nonce and grant read-only access to that recording's transcript exports only.
- **No Biometrics**: Speaker attribution relies strictly on conference signaling and isolated WebRTC receiver tracks — never voiceprints or biometric speaker embeddings.
- **Prompt Isolation & Stateless AI Synthesis**: All untrusted meeting content (transcripts, slide text, user notes, custom summary templates, Ask AI questions and evidence) is strictly separated from immutable system prompts via XML boundary sanitization (`wrap_untrusted_data`), zero server-side tool execution, and deterministic URL/control-character output stripping.
- **Structured Audit Logging**: Security-sensitive operations emit structured `meet.audit` events (`mcp.tool.write`, `rag.ask`, `template.create|update|delete|preview`, `summary.generate`) without logging secrets or plaintext questions/answers.
- **Agentic Threat Model (CSA / OWASP MAESTRO + OWASP AIVSS v0.8)**: See [`docs/security-threat-model.md`](docs/security-threat-model.md) for the 7-layer MAESTRO architecture mapping, OWASP Agentic AI Threats (T1–T15) analysis, cross-layer attack chains, OWASP AIVSS v0.8 risk register, and operator hardening controls.
- **Compliance & Operations**: See [`docs/compliance/`](docs/compliance/README.md) (GDPR DPIA/TOM/RoPA templates, EU AI Act Art. 4/50 mapping, works-council summary) and [`docs/operations.md`](docs/operations.md) (zero-egress `NetworkPolicy` operation, key rotation, backup & restore).

## Verifying Published Artifacts (Sigstore Cosign, SLSA & CycloneDX SBOMs)

All published container images (`ghcr.io/mayflower/meet-{meeting,worker,asr,asr-cpu}`) and OCI Helm charts (`oci://ghcr.io/mayflower/charts/meet`) are signed keylessly with **Sigstore Cosign** (GitHub Actions OIDC) and carry **SLSA Build Provenance** plus **CycloneDX SBOM** attestations:

```sh
# 1. Verify GitHub SLSA Build Provenance & CycloneDX SBOM attestations
gh attestation verify oci://ghcr.io/mayflower/meet-meeting:latest --owner mayflower
gh attestation verify oci://ghcr.io/mayflower/charts/meet:0.2.0 --owner mayflower

# 2. Verify Sigstore Cosign keyless signature
cosign verify \
  --certificate-identity-regexp '^https://github\.com/mayflower/meet/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  ghcr.io/mayflower/meet-meeting:latest

# 3. Verify signed SHA256SUMS attached to a tagged GitHub Release
cosign verify-blob \
  --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/mayflower/meet/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  SHA256SUMS
sha256sum -c SHA256SUMS
```

A machine-readable RFC 9116 `security.txt` is published at `https://mayflower.github.io/meet/.well-known/security.txt` and served by every mAIstack meet instance at `/.well-known/security.txt`.
