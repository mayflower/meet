# Enterprise Compliance & Governance Pack — mAIstack meet

**English · [Deutsch](README.de.md)**

> [!NOTE]
> This compliance pack provides verifiable technical evidence, statutory templates, and model agreement clauses to accelerate reviews by **Data Protection Officers (DPO / DSB)**, **CISOs / InfoSec**, **Legal Counsel**, and **Works / Staff Councils (*Betriebsrat* / *Personalrat*)**.
> It is engineering and compliance preparation documentation — not legal advice — and should be adapted to your organization's legal basis, internal policies, and applicable local co-determination law.

---

## Documents in This Pack (Bilingual EN / DE)

| Document (English) | Dokument (Deutsch) | Target Audience | Scope & Statutory Coverage |
| :--- | :--- | :--- | :--- |
| **[GDPR Compliance Pack: RoPA, TOMs, DPIA & Notices](gdpr-dpia-toms.md)** | **[DSGVO-Paket: VVT, TOMs, DSFA & Hinweise](gdpr-dpia-toms.de.md)** | DPO / DSB, Legal, InfoSec | Copy-ready **Art. 30** RoPA entry, **Art. 32** TOM catalog mapped to source code & Helm manifests, full **Art. 35** DPIA template (data-flow diagram, necessity/alternatives analysis, Art. 12–22 rights, 10-scenario risk matrix, sign-off block), and **Art. 13/14** participant notice templates (calendar invite, verbal script, full policy block). |
| **[EU AI Act & Works Council Brief](eu-ai-act-and-works-council.md)** | **[EU-AI-Act & Betriebsrat-/Personalrat-Paket](eu-ai-act-and-works-council.de.md)** | Legal, AI Governance, Works Council (*Betriebsrat* / *Personalrat*) | **Regulation (EU) 2024/1689** role & risk analysis (Art. 3, 4, 5, 6, Annex III, Art. 50, Art. 53(2)), 10-point technical guarantee sheet (*"What mAIstack meet technically NEVER does"*), and 10 copy-ready model clauses for a Works / Staff Agreement (*Betriebs-/Dienstvereinbarung*, BetrVG § 87(1) No. 6). |
| **[Security Threat Model](../security-threat-model.md)** | *(English technical specification)* | CISO, AppSec, Red Team | 7-layer CSA/OWASP MAESTRO architecture mapping, OWASP Agentic AI Threats (T1–T15), cross-layer attack chains, and OWASP AIVSS v0.8 risk register. |
| **[Production Operations & Zero-Egress](../operations.md)** | *(English runbook)* | SRE, Platform Engineering | PostgreSQL/S3 backup & restore, key rotation (`MEET_ENCRYPTION_KEY`, `MEET_API_TOKEN`), Alembic migration safety, and Kubernetes `NetworkPolicy` zero-egress profiles. |
| **[Third-Party & AI Model Notices](../../THIRD_PARTY_NOTICES.md)** | *(English license ledger)* | Legal, OSPO, Procurement | Software & AI model license table (AGPL-3.0, Apache-2.0, MIT, CC-BY-4.0), CycloneDX SBOM attestations, and CI license gate. |
| **[Security Policy & Artifact Verification](../../SECURITY.md)** | *(English policy + RFC 9116 `security.txt`)* | InfoSec, SOC, Auditors | Coordinated vulnerability disclosure, `/.well-known/security.txt`, Sigstore Cosign, SLSA Build Provenance, and `gh attestation verify` commands. |

---

## Verifiable Privacy-by-Design Guarantees

Every privacy claim in this pack corresponds directly to inspectable code and default configuration in this repository:

1. **100% self-hosted speech & AI processing:** Local **Qwen3-ASR 1.7B** (30 languages, GPU) or **Parakeet TDT 0.6B v3 ONNX** (25 European languages, CPU/GPU) in [`services/asr/app.py`](../../services/asr/app.py), local CPU INT8 ONNX Hybrid RAG embeddings in [`services/meeting/src/meet/rag.py`](../../services/meeting/src/meet/rag.py), and optional self-hosted **Ollama** (or an operator-approved internal OpenAI-compatible gateway) in [`services/meeting/src/meet/llm.py`](../../services/meeting/src/meet/llm.py).
2. **Zero biometric voiceprints or diarization:** Speaker attribution uses strictly isolated per-participant WebRTC `RTCRtpReceiver` tracks bound to conference session signaling ([`worker/src/capture.ts`](../../worker/src/capture.ts), [`worker/src/meet-page.ts`](../../worker/src/meet-page.ts)). If a provider does not expose a verified session binding, mAIstack meet outputs `attribution_unknown: true` transparently instead of guessing.
3. **Fail-closed camera exclusion:** Even when screen-share slide snapshots (`MEET_ENABLE_KEYFRAMES=true`) are enabled, participant webcams and mAIstack meet's own video tile are rejected fail-closed ([`worker/src/keyframes.ts`](../../worker/src/keyframes.ts)); outbound worker microphone access is blocked at the browser API layer.
4. **Visible presence & live `/privacy` notice in 30 languages:** mAIstack meet joins as a visible named participant (`mAIstack meet (<Inviter>)`), renders a `1280×720` live status/command video tile ([`worker/runtime/video-tile.ts`](../../worker/runtime/video-tile.ts)), and posts a localized chat notice linking directly to the instance's dynamically rendered `/privacy` page ([`services/meeting/src/meet/ui.py`](../../services/meeting/src/meet/ui.py)), which automatically reflects active retention windows, keyframe mode, and whether an external LLM endpoint is configured.
5. **Real-time individual opt-out & off-the-record pause:** Typing `no` or `opt out` in meeting chat immediately halts capture for that speaker and purges their segments, audio chunks, slide keyframes, and RAG chunks from PostgreSQL and S3. Typing `#pause` zeroes PCM audio in worker RAM, pauses slide capture, and switches the tile to amber **OFF THE RECORD** until `#resume`.
6. **Strict retention & single-click erasure:** Raw audio chunks default to **24 hours** (`MEET_AUDIO_RETENTION_HOURS=24`); transcripts and keyframes default to **30 days** (`MEET_TRANSCRIPT_RETENTION_DAYS=30`); metadata defaults to **90 days** (`MEET_METADATA_RETENTION_DAYS=90`), enforced automatically by [`retention_pass`](../../services/meeting/src/meet/retention.py) plus immediate deletion via `DELETE /v1/recordings/{id}`.
7. **Cryptographically verifiable supply chain:** All container images (`ghcr.io/mayflower/meet-*`) and the OCI Helm chart (`oci://ghcr.io/mayflower/charts/meet`) are signed keylessly with **Sigstore Cosign**, carry **SLSA Build Provenance** and **CycloneDX SBOM** attestations, and are continuously audited via CodeQL, Semgrep, Trivy, Gitleaks, Zizmor, Schemathesis, and OpenSSF Scorecard.

---

## Pre-Deployment Operator Compliance Checklist

Before rolling out mAIstack meet in production, operators should complete these 10 steps:

- [ ] **1. Legal basis & RoPA:** Adapt the [Art. 30 RoPA template](gdpr-dpia-toms.md#1-record-of-processing-activities-ropa--art-30-gdpr) and insert your controller & DPO contact details.
- [ ] **2. DPIA & DPO sign-off:** Review and sign the [Art. 35 DPIA](gdpr-dpia-toms.md#3-data-protection-impact-assessment-dpia--art-35-gdpr) with your DPO (mandatory if operating in a German/EU workplace context).
- [ ] **3. Works / Staff Council alignment:** Share the [EU AI Act & Works Council Brief](eu-ai-act-and-works-council.md) and adapt the model Works Agreement clauses (BetrVG § 87(1) No. 6 / BPersVG) prior to employee rollout.
- [ ] **4. Dedicated encryption key:** Configure a dedicated `MEET_ENCRYPTION_KEY` (separate from `MEET_API_TOKEN`) to encrypt OAuth2 calendar refresh tokens at rest.
- [ ] **5. Authentication & domain allowlist:** Enable OIDC / Microsoft Entra ID / Google Sign-In with explicit `MEET_OIDC_ALLOWED_DOMAINS` (and `MEET_ENTRA_AUTH_TENANT_ID` for single-tenant Entra ID).
- [ ] **6. Retention tuning:** Verify `MEET_AUDIO_RETENTION_HOURS` (default `24`), `MEET_TRANSCRIPT_RETENTION_DAYS` (default `30`), and `MEET_METADATA_RETENTION_DAYS` (default `90`) against corporate retention policies.
- [ ] **7. AI processing boundary:** Confirm whether summaries/Ask AI run 100% locally (`MEET_OLLAMA_URL`) or via an approved DPA-covered OpenAI-compatible gateway (`MEET_OPENAI_BASE_URL`), or keep `MEET_ENABLE_LLM_SUMMARY=false` for verbatim-only operation.
- [ ] **8. Network isolation:** Keep `networkPolicies.enabled: true` in `charts/meet` and optionally enforce zero-egress on `meet-asr` after pre-warming model caches (see [`docs/operations.md`](../operations.md)).
- [ ] **9. Transparency notice:** Verify `https://<your-domain>/privacy` reflects your actual runtime configuration (and set `MEET_PRIVACY_URL` if linking to a corporate privacy portal).
- [ ] **10. AI literacy & participant notice (EU AI Act Art. 4 & Art. 50):** Distribute the [calendar invite & briefing templates](gdpr-dpia-toms.md#4-copy-ready-participant-privacy-notices-art-13--14-gdpr) to meeting hosts.
