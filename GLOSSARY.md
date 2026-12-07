# mAIstack meet

Multi-provider meeting transcription and protocol ledger that joins Google Meet, Microsoft Teams, Cisco Webex, and Zoom calls, captures isolated participant audio and settled screen-share slides, and produces searchable, attributable meeting protocols.

## Language

### Recordings & Protocols

**Recording**:
A scheduled or ad-hoc conference session tracked from invitation through capture, transcription, retention, and deletion.
_Avoid_: Session, job, meeting item

**Attempt**:
A single concrete worker execution trying to join a **Recording** and stream its isolated audio and **Keyframes**.
_Avoid_: Run, worker instance, pod

**Source Binding**:
The verified mapping between a provider media stream and a real conference participant session, required for speaker attribution without voiceprints.
_Avoid_: Diarization, speaker guess, active-speaker heuristic

**Keyframe**:
A settled static snapshot captured exclusively from a positively verified screen-share feed during a **Recording** and aligned to its timeline.
_Avoid_: Screenshot, video frame, camera capture

**Protocol**:
The complete human-readable record of a **Recording**, combining attributed transcript turns, pause windows, **Keyframes**, notes, and optional summary.
_Avoid_: Output, dump, transcript file

**Protocol Projection**:
The canonical assembled view of a **Protocol** after speaker attribution, opt-out scrubbing, pause filtering, and glossary overrides, from which exports, emails, summaries, and search chunks are derived.
_Avoid_: Export payload, transcript dict, formatted response

**Reader Token**:
A scoped, read-only credential granting access to a single **Recording** and its **Protocol** without exposing operator or user privileges.
_Avoid_: Share key, bearer link

**Principal**:
An authenticated caller (operator, signed-in user, or scoped client) carrying verified identity, roles, and access scopes used to authorize access to **Recordings**, **Protocols**, and **Calendar Connections**.
_Avoid_: Auth dict, token user, caller object

**Finalization**:
The post-transcription phase of a **Recording** that produces optional summaries, enriches **Keyframes**, refreshes search indexing, and triggers **Protocol Writeback** and notifications.
_Avoid_: Post-processing pass, ASR tail, cleanup step

### Calendar Sync

**Calendar Connection**:
An authenticated user link to an external calendar provider (Google Calendar or Microsoft 365) used to synchronize upcoming meetings and write back **Protocol** links.
_Avoid_: OAuth account, integration row

**Synced Calendar Event**:
An upcoming or past meeting synchronized from a **Calendar Connection**, holding its conference URL, recurring series identity, and automatic recording toggle.
_Avoid_: Invite copy, calendar item

**Protocol Writeback**:
The idempotent insertion of a **Protocol** link and sanitized summary excerpt into the original calendar invitation of a **Synced Calendar Event**.
_Avoid_: Calendar patch, invite edit

### Browser Capture

**Capture Session**:
The lifecycle of media and telemetry capture inside a conference browser context, covering isolated audio transport, **Keyframe** upload, virtual video tile updates, and clean drain.
_Avoid_: Capture bridge, recorder helper

**Conference Driver**:
A provider-specific browser adapter (Google Meet, Microsoft Teams, Cisco Webex, Zoom, or Webex SDK) responsible for joining, lobby handling, chat controls, and room exit while delegating media transport to a **Capture Session**.
_Avoid_: Bot class, provider page
