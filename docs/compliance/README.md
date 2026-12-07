# Enterprise Compliance & Governance Pack (mAIstack meet)

> [!NOTE]
> These documents provide technical evidence and copy-ready templates to accelerate reviews by Data Protection Officers (DSB), CISOs, Legal Counsel, and Works Councils (*Betriebsrat* / *Personalrat*). They are engineering documentation — not legal advice — and should be adapted to your organization's legal basis and internal policies.

## Documents in This Pack

| Document | Audience | Contents |
| :--- | :--- | :--- |
| **[GDPR DPIA, TOMs & RoPA Pack](gdpr-dpia-toms.md)** | DPO / Datenschutzbeauftragte, InfoSec | Copy-ready Art. 30 RoPA (VVT) entry, Art. 32 TOMs table mapped to code controls, Art. 35 DPIA (DSFA) risk matrix, data-flow & retention schedule. |
| **[EU AI Act & Works Council Brief](eu-ai-act-and-works-council.md)** | Legal, AI Governance, Betriebsrat / Personalrat | EU AI Act role classification (Deployer), Art. 4 & Art. 50 compliance mapping, Annex III boundary analysis, and a 1-page technical guarantee sheet (*"What mAIstack meet technically never does"*). |
| **[Security Threat Model](../security-threat-model.md)** | CISO, AppSec, Red Team | 7-layer CSA/OWASP MAESTRO architecture mapping, OWASP Agentic AI Threats (T1–T15), and OWASP AIVSS v0.8 risk register. |
| **[Production Operations & Zero-Egress](../operations.md)** | SRE, Platform Engineering | PostgreSQL/S3 backup & restore, key rotation, Alembic safety, and Kubernetes `NetworkPolicy` zero-egress enforcement. |
| **[Third-Party & Model Notices](../../THIRD_PARTY_NOTICES.md)** | Legal, OSPO | Software and AI model license summary (AGPL-3.0, Apache-2.0, MIT, CC-BY-4.0) plus CycloneDX SBOM pointers. |

## Core Privacy-by-Design Guarantees (Verifiable in Source)

1. **Zero third-party speech/LLM clouds:** Local **Qwen3-ASR 1.7B** or **Parakeet TDT 0.6B v3 ONNX** (`services/asr/app.py`) and optional self-hosted **Ollama** / OpenAI-compatible internal LLM (`services/meeting/src/meet/llm.py`).
2. **No biometric voiceprints:** Speaker attribution comes strictly from isolated per-participant WebRTC `RTCRtpReceiver` tracks and conference signaling (`worker/src/capture.ts`, `worker/src/meet-page.ts`).
3. **No participant camera recording:** Even when screen-share slide snapshots (`MEET_ENABLE_KEYFRAMES=true`) are enabled, participant webcam feeds and mAIstack meet's own self-tile are rejected fail-closed (`worker/src/keyframe-sampler.ts`).
4. **Immediate in-call opt-out & off-the-record pause:** Typing `no` or `opt out` in meeting chat halts capture for that participant and purges their segments, audio chunks, and keyframes immediately; `#pause` zeroes PCM in worker RAM and switches the `1280×720` video tile to amber `OFF THE RECORD`.
5. **Short automatic retention:** Raw audio defaults to **24 hours** (`MEET_AUDIO_RETENTION_HOURS=24`); transcripts/keyframes and metadata expire automatically via `retention_pass` (`services/meeting/src/meet/retention.py`).
