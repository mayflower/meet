# ADR: Slide-Change Keyframes on Screen-Share Tracks Only

- **Status:** Implemented (2026-11-14)
- **Scope:** [keyframes.ts](../../worker/src/keyframes.ts), [keyframe-transport.ts](../../worker/runtime/keyframe-transport.ts), [meet-page.ts](../../worker/src/meet-page.ts), [keyframe_privacy.py](../../services/meeting/src/wortlaut/keyframe_privacy.py), [ingest.py](../../services/meeting/src/wortlaut/ingest.py)

## Decision

Capture sparse, settled static PNG snapshots (`<= 1280×720`) exclusively from positively verified screen-share feeds (never participant cameras or continuous video), aligned to the unified UTC recording timeline and exposed in the Web-UI, exports, and MCP (`get_keyframe` / `wortlaut://recordings/{id}/keyframes/{keyframe_id}`).

## Non-Negotiable Safety & Privacy Invariants

- **Fail-closed camera exclusion:** Only video sources proven via provider signaling (Meet/Teams/Webex SDP/CSI/screencast bindings) or dedicated share canvas (Zoom) with a uniquely bound presenter are sampled. Unknown/ambiguous tracks, participant webcams, and `wortlaut`'s own virtual video tile are rejected fail-closed.
- **Transient-flash filtering:** A 1 Hz 64×36 luma-grid sampler requires structural change *and* a 3-second settle window (plus 5 s cooldown and hard cap of 60 keyframes per recording), discarding accidental 1–2 s window switches in worker RAM without encoding or uploading a PNG.
- **Zero audio-clock impact:** Keyframe sampling runs bounded at 1 Hz and uploads via `KeyframeTransport` (concurrency 1) without causing `audio_clock.total_interruptions`.
- **In-call controls & deletion:** `#pause` immediately halts sampling; presenter chat opt-out (`no`/`nein`/`opt out`) suppresses further frames and deletes already-uploaded keyframes from S3 + PostgreSQL; authorized users can delete individual keyframes; 30-day retention purges keyframes alongside transcripts.
- **No native C image libraries in `wortlaut-meeting`:** PNG dimension/metadata validation and redaction use pure Python in [keyframe_privacy.py](../../services/meeting/src/wortlaut/keyframe_privacy.py) to avoid `Pillow`/`libpng` CVE exposure.
