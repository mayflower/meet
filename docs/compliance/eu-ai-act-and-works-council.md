# EU AI Act Mapping & Works Council Co-Determination Pack — mAIstack meet

**English · [Deutsch](eu-ai-act-and-works-council.de.md)** · [Compliance Index](README.md)

*Technical-regulatory reference and model works-agreement clauses for self-hosted **mAIstack meet** deployments. Supports AI Governance Officers, Legal Counsel, Data Protection Officers (DPOs), and Works / Staff Councils (*Betriebsrat* / *Personalrat*).*

---

## 1. EU AI Act (Regulation (EU) 2024/1689) Classification

| Regulatory Area | Classification for Self-Hosted mAIstack meet | Technical & Organizational Evidence |
| :--- | :--- | :--- |
| **Role of the operating organization (Art. 3(3)–(4), Art. 25)** | **Deployer (*Betreiber*)** when operating self-hosted open-weight models (`Qwen3-ASR`, `Parakeet TDT v3 ONNX`, local `Ollama`) internally without placing a modified AI system on the market under own name/trademark or substantially modifying its intended purpose into a high-risk use case. | Local inference in [`services/asr/app.py`](../../services/asr/app.py) and [`services/meeting/src/meet/llm.py`](../../services/meeting/src/meet/llm.py); zero fine-tuning on employee data. |
| **Prohibited AI practices (Art. 5 — in force since Feb 2, 2025)** | **Not applicable / technically excluded.** mAIstack meet performs **no** emotion recognition in the workplace (Art. 5(1)(f)), **no** biometric categorization (Art. 5(1)(g)), **no** social scoring (Art. 5(1)(c)), and **no** untargeted facial scraping (Art. 5(1)(e)). | Pure verbatim speech-to-text + optional neutral meeting summary; zero emotion/sentiment/tone classifiers, zero voiceprints, fail-closed camera exclusion ([`keyframes.ts`](../../worker/src/keyframes.ts)). |
| **High-Risk AI boundary (Art. 6 & Annex III No. 4 — Employment / HR)** | **Outside Annex III High-Risk** for general meeting minutes, project documentation, and knowledge retrieval — **strictly provided** operators prohibit repurposing transcripts or summaries for automated recruitment screening, promotion/termination decisions, task allocation, or employee performance/behavior evaluation. | Anchor explicit purpose limitation (*Zweckbindung*) and evidentiary exclusion (*Beweisverwertungsverbot*) in internal policy or Works Agreement (see [Section 3](#3-model-clauses-for-a-works--staff-agreement)). |
| **Transparency obligations (Art. 50 — enforceable Aug 2, 2026)** | **Supported by design:**<br/>• **Art. 50(1) (AI interaction notice):** Every meeting participant is visibly informed before and throughout recording that an AI transcription assistant is present.<br/>• **Art. 50(2)/(4) (AI-generated output distinction):** AI-generated summaries and Ask AI answers are clearly labeled and visually separated from verbatim transcript quotes and human scratchpad notes, with clickable `[HH:MM:SS]` source anchors. | Visible participant (`mAIstack meet (<Inviter>)`), live `1280×720` video tile ([`video-tile.ts`](../../worker/runtime/video-tile.ts)), localized chat intro ([`routes/attempts.py`](../../services/meeting/src/meet/routes/attempts.py)), dynamic `/privacy` page in 30 languages ([`ui.py`](../../services/meeting/src/meet/ui.py)), distinct UI/Markdown sections for AI summary vs. verbatim transcript. |
| **AI literacy (Art. 4 — in force since Feb 2, 2025)** | **Deployer organizational duty:** Ensure hosts and employees understand what mAIstack meet does (and cannot do), how to verify summary citations via `[HH:MM:SS]` anchors and 24h audio snippets, how ASR/LLM errors occur, and how to invoke `no` / `opt out` and `#pause` / `#resume`. | Built-in interactive 2-step UI onboarding, localized `/privacy` guide (30 languages), and [participant briefing templates](gdpr-dpia-toms.md#4-copy-ready-participant-privacy-notices-art-13--14-gdpr). |
| **Open-weight & GPAI model context (Art. 53(2))** | Local speech models (`Qwen3-ASR 1.7B` Apache-2.0, `Parakeet TDT 0.6B v3 ONNX` CC-BY-4.0) and optional local `Ollama` weights run exclusively on operator infrastructure with pinned model revisions (`MEET_ASR_MODEL_REVISION`). If an external commercial LLM API (`MEET_OPENAI_BASE_URL`) is enabled, verify the upstream GPAI provider's Art. 53 compliance and DPA. | [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md), [`services/asr/app.py`](../../services/asr/app.py), [`docs/configuration.md`](../configuration.md). |

---

## 2. Works Council Technical Guarantee Sheet (*What mAIstack meet Technically NEVER Does*)

Prepared for co-determination reviews (e.g., German **BetrVG § 87(1) No. 6**, **BPersVG § 80** / state staff council laws, or European Works Council consultations). Every statement below can be independently audited in the AGPL-3.0 source code:

| # | Co-Determination Question | Technical Guarantee in mAIstack meet | Verifiable Source / Manifest |
| :--- | :--- | :--- | :--- |
| **1** | **Does the tool listen covertly or invisibly?** | **No.** mAIstack meet joins visibly as its own named participant (`mAIstack meet (<Inviter>)`), waits in the lobby/waiting room until admitted, displays a `1280×720` live status/command video tile, and posts a localized chat notice linking directly to `/privacy`. | [`worker/runtime/video-tile.ts`](../../worker/runtime/video-tile.ts), [`routes/attempts.py`](../../services/meeting/src/meet/routes/attempts.py) |
| **2** | **Are faces or participant webcams recorded?** | **No.** Participant cameras are never recorded. Even when slide snapshots are enabled (`MEET_ENABLE_KEYFRAMES=true`), the sampler validates strictly for verified screen-share tracks and drops camera feeds and the self-tile fail-closed. | [`worker/src/keyframes.ts`](../../worker/src/keyframes.ts) |
| **3** | **Are biometric voiceprints or speaker profiles created?** | **No.** Speaker attribution comes strictly from physically isolated pre-mix WebRTC receiver tracks bound to conference participant sessions — never voiceprints, biometric embeddings, or mixed-audio diarization. If a binding is unavailable, mAIstack meet explicitly marks `attribution_unknown: true`. | [`worker/src/capture.ts`](../../worker/src/capture.ts), [`exports.py`](../../services/meeting/src/meet/exports.py) |
| **4** | **Can every individual object mid-call without leaving?** | **Yes, immediately.** Typing `no` or `opt out` (or `stop` / `widerspruch`) in the meeting chat halts audio and screen-share capture for that participant on the spot and purges their already-recorded segments, audio snippets, keyframes, and RAG chunks from PostgreSQL and S3. | [`worker/src/meet-page.ts`](../../worker/src/meet-page.ts), [`processing.py`](../../services/meeting/src/meet/processing.py) |
| **5** | **Can confidential topics be paused Off-the-Record?** | **Yes.** Typing `#pause` in chat immediately zeroes live PCM audio in worker RAM, suspends slide snapshots, and switches the video tile to high-visibility amber **OFF THE RECORD** until `#resume` / `#weiter` is typed. | [`worker/src/capture.ts`](../../worker/src/capture.ts), [`worker/runtime/video-tile.ts`](../../worker/runtime/video-tile.ts) |
| **6** | **Does employee speech flow to US AI clouds or model training?** | **No (in local mode).** Speech recognition (`Qwen3-ASR` / `Parakeet ONNX`), Hybrid RAG embeddings (CPU ONNX), and optional summaries (`Ollama`) run 100% on corporate infrastructure with zero external AI cloud calls and zero model training. Any optional external LLM endpoint is automatically disclosed on `/privacy`. | [`services/asr/app.py`](../../services/asr/app.py), [`networkpolicies.yaml`](../../charts/meet/templates/networkpolicies.yaml), [`ui.py`](../../services/meeting/src/meet/ui.py) |
| **7** | **Is raw audio kept indefinitely?** | **No.** Raw audio chunks are used solely for asynchronous transcription and 24-hour snippet spot-checking and are automatically and irreversibly purged after **24 hours** (`MEET_AUDIO_RETENTION_HOURS=24`). Transcripts/keyframes default to **30 days** (`retention_pass`) and can be deleted immediately via `DELETE /v1/recordings/{id}`. | [`retention.py`](../../services/meeting/src/meet/retention.py), [`routes/recordings.py`](../../services/meeting/src/meet/routes/recordings.py) |
| **8** | **Are there employee scores, emotion metrics, or behavioral analytics?** | **No.** mAIstack meet generates factual meeting documentation only (verbatim transcript, optional summary/decisions/action items). It computes **zero** sentiment, emotion, engagement, or productivity scores and offers no cross-meeting employee ranking or dashboard. | [`summary.py`](../../services/meeting/src/meet/summary.py), [`exports.py`](../../services/meeting/src/meet/exports.py) |
| **9** | **Can managers or AI agents silently read other people's meetings?** | **No.** Per-recording RBAC (`can_access_recording`) restricts access strictly to the organizer and invited attendees. External MCP agents require explicit per-user OAuth 2.1 consent, default to `mcp:read`, can only query that user's authorized meetings, and are revocable with 1 click at `/ui#view=mcp`. | [`oidc.py`](../../services/meeting/src/meet/oidc.py), [`mcp_oauth.py`](../../services/meeting/src/meet/mcp_oauth.py), [`mcp_server.py`](../../services/meeting/src/meet/mcp_server.py) |
| **10** | **Can the Works Council independently verify these guarantees?** | **Yes.** The entire codebase is open source (GNU AGPL-3.0), container images & Helm charts carry verifiable **SLSA Provenance**, **CycloneDX SBOMs**, and **Sigstore Cosign** signatures, and structured `meet.audit` logs + Kubernetes `NetworkPolicy` manifests allow repeatable technical audits. | [`SECURITY.md`](../../SECURITY.md), [`audit.py`](../../services/meeting/src/meet/audit.py), [`docs/operations.md`](../operations.md) |

---

## 3. Model Clauses for a Works / Staff Agreement

*Adaptable framework clauses for a Works Agreement (*Betriebsvereinbarung*) or Staff Agreement (*Dienstvereinbarung*) governing the deployment of **mAIstack meet**.*

### § 1 Scope & Purpose Limitation
1. This agreement governs the operation and use of the self-hosted meeting transcription and protocol system **mAIstack meet** across `[Organization / Sites]`.
2. mAIstack meet is deployed exclusively to assist with factual documentation of work meetings (verbatim transcripts, optional structured summaries, decisions, action items, and optional screen-share slide snapshots) and authorized internal protocol search.
3. Processing for any other purpose — in particular HR evaluation, recruitment screening, or disciplinary review — is prohibited.

### § 2 Prohibition of Performance and Behavioral Monitoring
1. Data generated by mAIstack meet (transcripts, summaries, speaking shares, audio verification snippets, slides, metadata, or audit logs) shall **never** be used to monitor or evaluate the performance, productivity, conduct, or emotional state of employees.
2. Any data obtained or evaluated in breach of paragraph 1 is subject to a strict **evidentiary exclusion (*Beweisverwertungsverbot*)** and may not be used to support adverse employment measures (warnings, transfers, dismissals, or performance appraisals).

### § 3 Transparency & Voluntariness
1. Covert recording is strictly prohibited. mAIstack meet must always join visibly with its live status video tile enabled and its localized chat notice linking to `/privacy`.
2. Meeting organizers shall announce the intended use of mAIstack meet in the calendar invitation and verbally at the start of the meeting.
3. Private, confidential, HR, works-council, medical, and 1:1 personal feedback meetings are excluded from automatic recording (`auto-join` remains disabled for 1:1 and private events).

### § 4 Right to Object (`no` / `opt out`) & Off-the-Record Pause (`#pause`)
1. Every employee and guest may object to transcription before or at any time during a meeting without stating reasons and without suffering any disadvantage.
2. Typing `no` or `opt out` in the meeting chat immediately excludes the participant and triggers automatic deletion of their prior audio chunks, transcript segments, shared slides, and search index entries from that meeting.
3. Any participant may trigger Off-the-Record mode at any time via `#pause` in chat; recording resumes only upon `#resume` / `#weiter` with agreement of the attendees.

### § 5 Prohibition of Biometrics & Camera Recording
1. Biometric voiceprinting, speaker diarization models, facial recognition, and emotion/sentiment analysis are technically disabled and remain permanently prohibited.
2. Participant webcam streams shall never be recorded. If screen-share slide capture (`MEET_ENABLE_KEYFRAMES=true`) is enabled, only static snapshots of verified screen-share tracks may be stored, and any participant may request immediate deletion of individual slides.

### § 6 Hosting, AI Processing & Retention Periods
1. Speech recognition (`Qwen3-ASR` / `Parakeet ONNX`), search indexing, database, and object storage run exclusively on `[self-hosted infrastructure in the EU / Germany]`.
2. AI protocol summaries and Ask AI Q&A run via `[self-hosted Ollama / approved LLM gateway documented in Annex A]`. Any change to an external AI processor requires prior co-determination and written consent of the Works Council.
3. Statutory maximum retention periods are enforced automatically:
   - Isolated raw audio verification chunks: **`24 hours`** (`MEET_AUDIO_RETENTION_HOURS=24`)
   - Transcripts, summaries, RAG chunks & slide snapshots: **`[30] days`** (`MEET_TRANSCRIPT_RETENTION_DAYS=30`)
   - Recording metadata: **`[90] days`** (`MEET_METADATA_RETENTION_DAYS=90`)

### § 7 Access Control, Sharing & MCP Integration
1. Access to recordings and protocols is restricted strictly to the meeting organizer and invited participants via corporate SSO (`OIDC` / `Entra ID`). System administrators access production data solely for documented maintenance/support incidents.
2. Read-only protocol links (`meet-read-…`) may only be shared with individuals who have a legitimate business need.
3. Connecting AI clients via the OAuth 2.1 MCP server (`/mcp`) is optional, requires individual user consent, defaults to read-only (`mcp:read`), and remains strictly limited to the authenticated user's own meetings.

### § 8 Logging, Audits & Works Council Inspection Rights
1. Security-relevant actions are logged in structured `meet.audit` logs without storing plaintext transcripts, Ask AI prompts, or credentials.
2. The Works Council has the right to inspect the deployed configuration (`charts/meet` values, `NetworkPolicy`, retention settings, active LLM endpoint on `/privacy`), review audit summaries, and consult an external expert pursuant to § 80(3) BetrVG where needed.

### § 9 Information & AI Literacy (EU AI Act Art. 4)
1. Prior to rollout, all employees receive concise guidance on how mAIstack meet works, its technical limits (possible ASR/LLM inaccuracies, mandatory human review via `[HH:MM:SS]` citations), and how to exercise `no` / `opt out` and `#pause`.

### § 10 Effective Date, Evaluation & Termination
1. This agreement enters into force on `[Date]`.
2. The parties shall jointly evaluate the operation of mAIstack meet after `[6 / 12] months`.
3. Either party may terminate this agreement with `[3 months]` notice; statutory post-termination effect (*Nachwirkung*) applies only insofar as required by mandatory law.

---

## 4. Co-Determination & Rollout Preparation Checklist

- [ ] **1. Assemble the review dossier:** Hand over this pack, the [GDPR Pack (RoPA, TOMs, DPIA)](gdpr-dpia-toms.md), and the [Security Threat Model](../security-threat-model.md) to DPO and Works Council together.
- [ ] **2. Prepare a live sandbox demo:** Demonstrate visible lobby join, `1280×720` Horizon video tile, live `#pause` amber Off-the-Record mode, live `no` / `opt out` instant purge, and `/privacy` page.
- [ ] **3. Document runtime parameters in Annex A:** Record exact `MEET_ASR_BACKEND`, `MEET_ENABLE_LLM_SUMMARY`, `MEET_OLLAMA_URL` / `MEET_OPENAI_BASE_URL`, `MEET_ENABLE_KEYFRAMES`, retention values, and `NetworkPolicy` status.
- [ ] **4. Verify artifact provenance:** Optionally include `cosign verify` and `gh attestation verify` outputs for the deployed release tag in the handover file.
- [ ] **5. Run Art. 4 employee briefing:** Publish the short guide and [calendar invite notice](gdpr-dpia-toms.md#4-copy-ready-participant-privacy-notices-art-13--14-gdpr) before enabling calendar auto-sync.
