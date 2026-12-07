# GDPR Compliance Pack: RoPA (Art. 30), TOMs (Art. 32) & DPIA Template (Art. 35)

*German / English reference template for self-hosted **mAIstack meet** deployments.*

---

## 1. Record of Processing Activities / Verarbeitungsverzeichnis-Baustein (Art. 30 DSGVO)

| Field / Feld | Template Entry / Musterangabe |
| :--- | :--- |
| **Processing activity / Verarbeitungstätigkeit** | Automated speaker-attributed meeting transcription, optional AI protocol summarization, and calendar writeback (mAIstack meet). |
| **Controller / Verantwortlicher** | Operating organization (100 % self-hosted; no external ASR/transcription processor). |
| **Data subjects / Betroffene Personen** | Internal employees and external meeting participants joining recorded online calls (Google Meet, Microsoft Teams, Cisco Webex, Zoom). |
| **Categories of personal data / Datenkategorien** | Spoken audio (temporary PCM16 chunks), verbatim transcript text, speaker display names & provider participant session IDs, meeting titles/timestamps/attendee emails, optional settled screen-share slide PNGs (never camera video), optional user notes and AI summaries, OAuth2 calendar tokens (encrypted at rest). |
| **Special categories (Art. 9)?** | Not targeted; **no biometric voiceprints or facial templates** are created or stored. |
| **Recipients / Empfänger** | Authorized meeting organizers/attendees (strictly tenant- & recording-scoped via OIDC RBAC or scoped `meet-read-…` share token); no third-party AI cloud processors when using local ASR + local Ollama. |
| **Third-country transfers / Drittlandübermittlung** | None by mAIstack meet itself. The ephemeral browser worker connects only to the conference platform already chosen by the meeting organizer (Meet/Teams/Webex/Zoom). |
| **Retention periods / Löschfristen** | Raw audio chunks (S3/RustFS): **24 h** (`MEET_AUDIO_RETENTION_HOURS=24`); transcripts & slide keyframes: **30 days** (`MEET_TRANSCRIPT_RETENTION_DAYS=30`); metadata: **90 days** (`MEET_METADATA_RETENTION_DAYS=90`). Immediate deletion available via `DELETE /v1/recordings/{id}` or in-call chat `no` / `opt out`. |

---

## 2. Technical and Organizational Measures / TOM-Übersicht (Art. 32 DSGVO)

Every measure below maps directly to an auditable control in this repository:

| GDPR Control Area | Concrete Implementation in mAIstack meet | Code / Manifest Reference |
| :--- | :--- | :--- |
| **Confidentiality & Access Control (Zugangs-/Zugriffskontrolle)** | Multi-provider OIDC PKCE sign-in (Google, Microsoft Entra ID, generic OIDC) with email-domain/tenant allowlists; per-recording ownership & attendee authorization (`can_access_recording`); scoped HMAC-SHA256 `meet-read-…` tokens with per-recording rotatable nonce; OAuth 2.1 PKCE with explicit scopes (`mcp:read`, `mcp:write`) for MCP clients. | [`oidc.py`](../../services/meeting/src/meet/oidc.py), [`reader_tokens.py`](../../services/meeting/src/meet/reader_tokens.py), [`mcp_oauth.py`](../../services/meeting/src/meet/mcp_oauth.py) |
| **Encryption in Transit & at Rest** | HTTPS/TLS via Ingress/reverse proxy; WebRTC DTLS-SRTP for media; AES-GCM / Fernet application-layer encryption for stored Google/M365 calendar OAuth2 refresh tokens using dedicated `MEET_ENCRYPTION_KEY`; non-root containers & Kubernetes Secrets. | [`calendar_oauth.py`](../../services/meeting/src/meet/calendar_oauth.py), [`settings.py`](../../services/meeting/src/meet/settings.py), [`charts/meet`](../../charts/meet/templates/workloads.yaml) |
| **Isolation & Least Privilege** | Every recording runs in an ephemeral, single-attempt Kubernetes `Job` or unprivileged Docker container (`CapDrop: ALL`, `no-new-privileges`, `readOnlyRootFilesystem` where applicable) with a short-lived attempt credential. `NetworkPolicy` isolates `meet-asr`, PostgreSQL, and S3 from external egress and isolates `meet-worker` from RFC1918/cloud metadata endpoints (`169.254.169.254`). | [`controller.py`](../../services/meeting/src/meet/controller.py), [`networkpolicies.yaml`](../../charts/meet/templates/networkpolicies.yaml), [`docker-compose.yml`](../../docker-compose.yml) |
| **Data Minimization & Purpose Limitation** | Isolated pre-mix WebRTC audio capture without biometrics; outbound worker microphone strictly rejected (`NotFoundError`); participant camera streams rejected fail-closed by the slide keyframe sampler; automatic 24h raw-audio purge (`retention_pass`). | [`capture.ts`](../../worker/src/capture.ts), [`keyframe-sampler.ts`](../../worker/src/keyframe-sampler.ts), [`retention.py`](../../services/meeting/src/meet/retention.py) |
| **Transparency & Intervention Rights (Art. 12–21)** | Visible `1280×720` live video tile announcing active transcription and chat controls (`no` / `opt out`, `#pause` / `#resume`), localized chat intro linking to `/privacy`, instant per-speaker purge on `no` / `opt out`, RAM-zeroing during `#pause`, full deletion via `DELETE /v1/recordings/{id}` (including RAG chunks & S3 objects). | [`video-tile.ts`](../../worker/runtime/video-tile.ts), [`processing.py`](../../services/meeting/src/meet/processing.py), [`routes/recordings.py`](../../services/meeting/src/meet/routes/recordings.py) |
| **Accountability & Auditability** | Structured `meet.audit` log events for security- and privacy-relevant mutations (`summary.generate`, `rag.ask`, `mcp.tool.write`, `mail.delivery.retry`, `template.*`) with log-injection sanitization (`audit_safe`) and without logging raw transcripts, questions, answers, or secrets. | [`audit.py`](../../services/meeting/src/meet/audit.py), [`routes/recordings.py`](../../services/meeting/src/meet/routes/recordings.py) |
| **Supply-Chain Integrity** | Keyless Sigstore Cosign signatures, SLSA Build Provenance, CycloneDX SBOM attestations, CodeQL, Semgrep, Trivy, Gitleaks, Zizmor, and OpenSSF Scorecard. | [`release.yml`](../../.github/workflows/release.yml), [`security.yml`](../../.github/workflows/security.yml), [`scorecard.yml`](../../.github/workflows/scorecard.yml) |

---

## 3. Data Protection Impact Assessment / DSFA-Risikomatrix (Art. 35 DSGVO)

| Risk Scenario | Likelihood / Severity (Unmitigated) | Built-In Technical Mitigation | Residual Risk |
| :--- | :--- | :--- | :--- |
| **Covert recording without participant awareness** | High / High | Visible named participant (`meet (<Inviter>)`), live `1280×720` status/command video tile, automatic chat intro linking to `/privacy`, waiting-room hold until host admits. | Low |
| **Recording a participant who objects mid-call** | Medium / High | Live chat `no` / `opt out` immediately halts capture for that participant and purges their segments, keyframes, audio chunks, and RAG index entries from PostgreSQL & S3. | Low |
| **Sensitive off-the-record discussion during a call** | Medium / Medium | Any participant can type `#pause` in chat → immediate PCM zeroing in worker RAM, slide sampling paused, amber `OFF THE RECORD` video tile until `#resume`. | Low |
| **Biometric voice profiling / unauthorized speaker guessing** | Medium / High | No voiceprints, no diarization, no embeddings of voices; unattributable tracks are explicitly marked `attribution_unknown: true` instead of guessed. | Negligible |
| **Unintended capture of participant webcams** | Medium / High | Keyframe sampler is fail-closed: only verified screen-share tracks are sampled; participant camera feeds and mAIstack meet's own self-tile are rejected. | Negligible |
| **Prompt injection exfiltrating transcript data via LLM** | Medium / High | XML untrusted-data boundary sanitization (`wrap_untrusted_data`), stateless synthesis with zero server-side LLM tool calls, deterministic URL/control-character output stripping. | Low |
| **Cross-tenant data access or token leakage** | Low / High | Per-recording RBAC checks, Entra ID `nOAuth` defense, single-recording HMAC reader tokens, encrypted OAuth tokens, scoped ephemeral worker credentials, `NetworkPolicy` isolation. | Low |
