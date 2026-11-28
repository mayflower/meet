# Worker Public Browser Scripts (`worker/public`)

## Overview
Static browser-executed worker scripts served under `/sdk/` by the local HTTPS asset server and loaded directly into dedicated Web Worker and `AudioWorklet` scopes during meeting capture. They perform zero-mutation WebRTC encoded audio frame metadata observation and real-time 16 kHz mono PCM resampling without blocking the main browser thread.

## Interface
- `[encoded-audio-observer.js:onrtctransform]`: Dedicated Web Worker `RTCRtpScriptTransform` handler keyed by `transformer.options.id` that pipes incoming encoded audio frames through a pass-through `TransformStream`, counting frames and caching the latest RTP metadata snapshot (`timestamp`, `rtp_timestamp`, `synchronization_source`, `contributing_sources`, `payload_type`, `receive_time`, `capture_time`, `mime_type`) per source.
- `[encoded-audio-observer.js:onmessage]`: Pull-based control message handler supporting `{type: 'forget', id}` to evict a source entry and `{type: 'snapshot', id}` returning `{type: 'snapshot', id, evidence}` (`state` is `'waiting_frames'`, `'observing'`, or `'metadata_unavailable'`); emits `{type: 'ready'}` on startup and `{type: 'failed', id}` on stream pipeline failure.
- `[pcm-worklet.js:PcmCapture]` (registered via `registerProcessor('wortlaut-pcm', PcmCapture)`): `AudioWorkletProcessor` with k-rate parameter `capturing` (`defaultValue: 1`, range `0..1`) that initializes `globalThis.LibSampleRate.create(1, sampleRate, 16000, {converterType: SRC_SINC_FASTEST})`, mixes input channels to mono, resamples to 16 kHz signed 16-bit little-endian PCM, and posts `{type: 'ready'}`, `{type: 'pcm', start_sample, first_frame, input_rate, bytes}`, `{type: 'gap', start_sample, first_frame, input_rate, sample_count}`, `{type: 'stopped', final_sample}`, or `{type: 'error', reason}` (`'resampler_initialization'` or `'capture_clock_unknown'`) over `this.port`.
- Build-staged subdirectory `vendor/`: Holds `vendor/meetings.min.js`, copied from `node_modules/webex/umd/meetings.min.js` at build time by [../scripts/README.md](../scripts/README.md) (`assets.mjs`) and served under `/sdk/vendor/`.

## Invariants
- `[encoded-audio-observer.js:onrtctransform]`: Pass-through observation only — incoming frames are enqueued unmodified, unclonable/unreordered, and undecoded; `contributing_sources` is capped at 64 entries (`slice(0, 64)`), and `sources` entries are deleted in `.finally()` when the transform ends.
- `[encoded-audio-observer.js:onmessage]`: Snapshots are strictly pull-based from the page so a busy main thread cannot accumulate one `postMessage` per media frame.
- `[pcm-worklet.js:PcmCapture]`: Assumes `globalThis.LibSampleRate` is loaded into the AudioWorklet scope prior to loading `pcm-worklet.js`.
- `[pcm-worklet.js:PcmCapture.process]` / `[pcm-worklet.js:PcmCapture.emit]`: Missing/empty input quanta after `firstFrame !== null` advance the resampler filter clock with zero frames while recording contiguous `missing` intervals and emitting `{type: 'gap'}` rather than fabricated silence PCM; pre-init audio is buffered in `pending` up to 2,048 entries before degrading overflow to gap frame counts; if both input and output quantum sizes are zero after start, the processor fails closed with `capture_clock_unknown`, destroys the converter, and returns `false`.
- `[pcm-worklet.js:PcmCapture.constructor]`: On `{type: 'stop'}`, drains resampler filter delay with 4,096 zero samples clamped strictly to `Math.floor(inputCount * 16000 / sampleRate) - outputCount`, destroys the native converter, and posts `stopped` with `final_sample`.

## Side Effects
- `[encoded-audio-observer.js:sources]`: Maintains an in-worker `Map` of active transform states and posts control/snapshot messages to the parent page.
- `[pcm-worklet.js:PcmCapture]`: Allocates and destroys a `LibSampleRate` WASM resampler instance and transfers `ArrayBuffer` ownership (`[bytes]`) for every emitted PCM chunk over `MessagePort`.

## Verification
- Run: `npm --prefix worker test`
- Run: `npm --prefix worker run build && npm --prefix worker run typecheck && npm --prefix worker run lint`
