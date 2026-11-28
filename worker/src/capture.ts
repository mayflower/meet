import {type Binding, type Chunk, Chunker} from './chunks.js';

export type CaptureSink = {
  chunk: (metadata: Chunk, pcm: Uint8Array) => void;
  begin: (metadata: Record<string, unknown>) => void;
  bind?: (metadata: Record<string, unknown>) => void;
  end: (metadata: Record<string, unknown>) => void;
  gap: (metadata: Record<string, unknown>) => void;
  keyframe?: (metadata: Record<string, unknown>, png: Uint8Array) => void;
  isOptedOut?: (binding: Binding) => boolean;
  activity?: (info: {
    level: number;
    provider_source_id?: string;
    participant_id?: string | null;
    participant_name?: string | null;
    speaker_id?: string | null;
  }) => void;
  error: (reason: string) => void;
};
type Handle = {stop: () => Promise<void>; suspend: () => void;
  rebind: (binding: Binding) => void;
  restart: () => Promise<Handle>; error: (reason: string) => void};
export type AudioClock = {state: string; total_interruptions: number;
  interruptions: {reason: 'suspended' | 'interrupted'; observed_start_utc: string;
    observed_end_utc: string | null}[]};

export class AudioCapture {
  private readonly captures = new Map<MediaStreamTrack, Promise<Handle>>();
  private readonly context = new AudioContext();
  private anchor!: {monotonic_ms: number; utc: string; context_time: number};
  private clockAnchor!: {monotonic_ms: number; context_time: number};
  private readonly interruptions: AudioClock['interruptions'] = [];
  private totalInterruptions = 0;
  private paused?: {interval?: AudioClock['interruptions'][number]};
  private resumeTimer?: ReturnType<typeof setTimeout>;
  private modules!: Promise<void>;
  private useWorkerFallback = false;
  private closed = false;
  private muted = false;

  constructor(private readonly worklets: {
    resampler: string;
    pcm: string;
    createWorker?: (sampleRate: number) => Worker;
  }) {}

  setMuted(muted: boolean) {
    this.muted = muted;
  }

  async initialize() {
    await this.context.resume();
    this.anchor = {monotonic_ms: performance.now(), utc: new Date().toISOString(),
      context_time: this.context.currentTime};
    this.clockAnchor = {...this.anchor};
    this.context.addEventListener('statechange', this.onClockState);
    this.modules = (async () => {
      try {
        await this.context.audioWorklet.addModule(this.worklets.resampler);
        await this.context.audioWorklet.addModule(this.worklets.pcm);
      } catch (err) {
        if (!this.worklets.createWorker) throw err;
        this.useWorkerFallback = true;
      }
    })();
    await this.modules;
  }

  inspectClock(): AudioClock {
    return {state: this.context.state, total_interruptions: this.totalInterruptions,
      interruptions: this.interruptions.map((interval) => ({...interval}))};
  }

  nowUtc(): string {
    return this.anchor ? this.observedUtc() : new Date().toISOString();
  }

  private observedUtc() {
    return new Date(Date.parse(this.anchor.utc) + performance.now() - this.anchor.monotonic_ms).toISOString();
  }

  private readonly onClockState = () => {
    if (this.closed || this.context.state === 'closed') return;
    if (this.context.state !== 'running') {
      if (this.paused) return;
      const interval: AudioClock['interruptions'][number] | undefined = this.captures.size ? {
        reason: this.context.state === 'suspended' ? 'suspended' : 'interrupted',
        observed_start_utc: this.observedUtc(), observed_end_utc: null,
      } : undefined;
      this.paused = {interval};
      if (interval) {
        this.totalInterruptions++;
        this.interruptions.push(interval);
        if (this.interruptions.length > 64) this.interruptions.shift();
      }
      const suspending = Promise.all([...this.captures.values()].map((pending) =>
        pending.then((handle) => handle.suspend())));
      this.resumeTimer = setTimeout(() => {
        for (const pending of this.captures.values()) {
          void pending.then((handle) => handle.error('audio_context_resume_timeout')).catch(() => {});
        }
      }, 5000);
      // Disable old processors before requesting resume; otherwise a fast
      // resume can accept new frames on the pre-interruption sample clock.
      void suspending.then(() => {
        if (!this.closed && this.paused) return this.context.resume();
        return undefined;
      }).catch(() => {
        for (const pending of this.captures.values()) {
          void pending.then((handle) => handle.error('audio_context_resume_failed')).catch(() => {});
        }
      });
      return;
    }
    if (!this.paused) return;
    if (this.paused.interval) this.paused.interval.observed_end_utc = this.observedUtc();
    this.paused = undefined;
    clearTimeout(this.resumeTimer);
    // currentTime did not advance while suspended. Keep the meeting's original
    // UTC anchor, but rebase the rendering clock and start fresh source epochs.
    this.clockAnchor = {monotonic_ms: performance.now(), context_time: this.context.currentTime};
    for (const [track, pending] of this.captures) {
      const replacement = pending.then(async (handle) => {
        await handle.stop();
        if (this.closed || track.readyState === 'ended') return handle;
        return handle.restart();
      });
      this.captures.set(track, replacement);
      void replacement.catch(() => {}); // Initialization already reports its reason.
    }
  };

  async attach(track: MediaStreamTrack, meetingId: string, attemptId: string,
               binding: Binding, sink: CaptureSink): Promise<boolean> {
    if (this.closed || track.readyState === 'ended' || this.captures.has(track)) return false;
    // Reserve before awaiting initialization, so duplicate SDK events cannot attach twice.
    const pending = this.create(track, meetingId, attemptId, binding, sink);
    this.captures.set(track, pending);
    await pending;
    return true;
  }

  async rebind(track: MediaStreamTrack, binding: Binding): Promise<boolean> {
    const pending = this.captures.get(track);
    if (!pending || this.closed || track.readyState === 'ended') return false;
    (await pending).rebind(binding);
    return true;
  }

  async detach(track: MediaStreamTrack) {
    const pending = this.captures.get(track);
    if (!pending) return;
    // Keep the reservation until flush/EOS completes. A concurrent global stop
    // must also wait for this handle before closing the shared AudioContext.
    try { await (await pending).stop(); }
    finally { if (this.captures.get(track) === pending) this.captures.delete(track); }
  }

  private createCaptureNode(): {
    audioNode: AudioNode;
    port: {
      onmessage: ((event: MessageEvent) => void) | null;
      postMessage: (message: unknown) => void;
      close: () => void;
    };
    disableCapturing: () => void;
  } {
    if (!this.useWorkerFallback) {
      const workletNode = new AudioWorkletNode(this.context, 'wortlaut-pcm', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      });
      return {
        audioNode: workletNode,
        port: workletNode.port,
        disableCapturing: () => {
          workletNode.parameters.get('capturing')!.setValueAtTime(0, this.context.currentTime);
        },
      };
    }
    const scriptNode = this.context.createScriptProcessor(1024, 1, 1);
    const worker = this.worklets.createWorker!(this.context.sampleRate);
    let capturing = 1;
    scriptNode.onaudioprocess = (event) => {
      if (capturing === 0) return;
      const input = event.inputBuffer.getChannelData(0);
      const copy = new Float32Array(input.length);
      copy.set(input);
      worker.postMessage(
        {
          type: '__process',
          samples: copy,
          capturing,
          currentFrame: Math.round(this.context.currentTime * this.context.sampleRate),
        },
        [copy.buffer],
      );
    };
    const port = {
      get onmessage() { return worker.onmessage; },
      set onmessage(fn: ((event: MessageEvent) => void) | null) { worker.onmessage = fn; },
      postMessage: (message: unknown) => { worker.postMessage(message); },
      close: () => { scriptNode.onaudioprocess = null; worker.terminate(); },
    };
    return {
      audioNode: scriptNode,
      port,
      disableCapturing: () => { capturing = 0; },
    };
  }

  private async create(track: MediaStreamTrack, meetingId: string, attemptId: string,
                       binding: Binding, sink: CaptureSink): Promise<Handle> {
    await this.modules;
    const streamId = crypto.randomUUID();
    const epoch = crypto.randomUUID();
    const {audioNode, port, disableCapturing} = this.createCaptureNode();
    const source = this.context.createMediaStreamSource(new MediaStream([track]));
    const clockAnchor = {...this.clockAnchor};
    let chunker: Chunker | undefined;
    let currentBinding: Binding = {...binding};
    let pendingBinding: Binding | undefined;
    let lastBoundSample = 0;
    let gapStart = 0, gapEnd = 0;
    let lastActivityAt = -Infinity;
    let accumSumSq = 0;
    let accumCount = 0;
    const flushGap = () => {
      if (gapEnd === gapStart || !chunker) return;
      const range = chunker.gap(gapStart, gapEnd - gapStart);
      sink.gap({type: 'gap', id: `${attemptId}/${streamId}/${epoch}/${range.sequence}/gap`,
        stream_id: streamId, epoch, ...range, reason: 'capture_input_missing', final: true});
      gapStart = gapEnd;
    };
    const applyPendingBind = () => {
      if (!pendingBinding || !chunker || stopping) return;
      flushGap();
      if (currentBinding.attribution_unknown && !pendingBinding.attribution_unknown &&
          chunker.startSample >= 1 && lastBoundSample === 0) {
        const sample = chunker.startSample;
        currentBinding = {...pendingBinding};
        pendingBinding = undefined;
        lastBoundSample = sample;
        chunker.rebindCurrentBuffer(currentBinding);
        sink.bind?.({type: 'bind', id: `${attemptId}/${streamId}/${epoch}/${sample}/bind`,
          stream_id: streamId, epoch, start_sample: sample, ...currentBinding});
        return;
      }
      const sample = chunker.finalSample;
      const urgentOptOutSwitch = Boolean(sink.isOptedOut?.(pendingBinding) && !sink.isOptedOut?.(currentBinding));
      const resolvingUnknown = currentBinding.attribution_unknown && !pendingBinding.attribution_unknown;
      const minRebindDelta = urgentOptOutSwitch || resolvingUnknown ? 1 : 16000 * 0.25;
      if (sample <= lastBoundSample || (lastBoundSample > 0 && sample - lastBoundSample < minRebindDelta)) return;
      chunker.flush();
      currentBinding = {...pendingBinding};
      pendingBinding = undefined;
      lastBoundSample = sample;
      chunker.bindAtSample(currentBinding, sample);
      sink.bind?.({type: 'bind', id: `${attemptId}/${streamId}/${epoch}/${sample}/bind`,
        stream_id: streamId, epoch, start_sample: sample, ...currentBinding});
    };
    let ended!: () => void;
    const done = new Promise<void>((resolve) => { ended = resolve; });
    let ready!: () => void;
    let failed!: (error: Error) => void;
    const initialized = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject; });
    port.onmessage = ({data}) => {
      if (data.type === 'ready') { ready(); return; }
      if (data.type === 'error') {
        sink.error(data.reason); failed(new Error(data.reason)); ended(); return;
      }
      if (data.type === 'pcm' || data.type === 'gap') {
        if (!chunker) {
          const origin = clockAnchor.monotonic_ms +
            (data.first_frame / data.input_rate - clockAnchor.context_time) * 1000;
          const identity = {meeting_id: meetingId, attempt_id: attemptId, stream_id: streamId,
            epoch, sample_rate: 16000 as const, channels: 1 as const, encoding: 'pcm_s16le' as const,
            monotonic_origin_ms: origin, session_monotonic_origin_ms: this.anchor.monotonic_ms,
            session_utc_origin: this.anchor.utc};
          chunker = new Chunker(identity, currentBinding, sink.chunk);
          sink.begin({...identity, ...currentBinding, type: 'begin', id: `${attemptId}/${streamId}/${epoch}/begin`});
        }
        try {
          if (data.type === 'gap') {
            if (gapStart === gapEnd) gapStart = gapEnd = chunker.finalSample;
            if (data.start_sample !== gapEnd) throw new Error('Non-contiguous gap');
            gapEnd += data.sample_count;
            if (gapEnd - gapStart >= 16000 * 5) {
              const rest = gapEnd - (gapStart + 16000 * 5);
              gapEnd -= rest; flushGap(); gapEnd += rest;
            }
          } else {
            const activeTargetBind = pendingBinding ?? currentBinding;
            const silenceFrame = this.muted || Boolean(sink.isOptedOut?.(activeTargetBind));
            const pcmBytes = silenceFrame
              ? new Uint8Array(data.bytes.byteLength)
              : new Uint8Array(data.bytes);
            flushGap(); chunker.append(pcmBytes, data.start_sample);
            if (sink.activity && pcmBytes.byteLength >= 2) {
              if (silenceFrame) {
                accumSumSq = 0;
                accumCount = 0;
              } else {
                const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
                for (let i = 0; i + 1 < pcmBytes.byteLength; i += 8) {
                  const s = view.getInt16(i, true) / 32768;
                  accumSumSq += s * s;
                  accumCount += 1;
                }
              }
              const nowMs = performance.now();
              if (nowMs - lastActivityAt >= 120) {
                const rms = accumCount > 0 ? Math.sqrt(accumSumSq / accumCount) : 0;
                accumSumSq = 0;
                accumCount = 0;
                lastActivityAt = nowMs;
                const activeBind = pendingBinding ?? currentBinding;
                sink.activity({
                  level: Math.min(1, rms * 4.2),
                  provider_source_id: activeBind.provider_source_id,
                  participant_id: activeBind.participant_id ?? null,
                  participant_name: activeBind.participant_name ?? null,
                  speaker_id: activeBind.speaker_id ?? null,
                });
              }
            }
            if (pendingBinding) applyPendingBind();
          }
        }
        catch { sink.error('audio_discontinuity'); }
      } else if (data.type === 'stopped') {
        flushGap();
        chunker?.flush();
        if (chunker) sink.end({type: 'end', id: `${attemptId}/${streamId}/${epoch}/end`,
          stream_id: streamId, epoch, final_sample: chunker.finalSample,
          last_sequence: chunker.lastSequence});
        ready();
        ended();
      }
    };
    let stopping: Promise<void> | undefined;
    const handle: Handle = {error: sink.error,
      rebind: (next: Binding) => {
        if (currentBinding.provider_source_id === next.provider_source_id &&
            currentBinding.speaker_id === next.speaker_id &&
            currentBinding.source_kind === next.source_kind &&
            currentBinding.attribution_unknown === next.attribution_unknown &&
            currentBinding.participant_id === next.participant_id &&
            currentBinding.participant_name === next.participant_name) {
          pendingBinding = undefined;
          return;
        }
        const active = pendingBinding ?? currentBinding;
        if (active.provider_source_id === next.provider_source_id &&
            active.speaker_id === next.speaker_id &&
            active.source_kind === next.source_kind &&
            active.attribution_unknown === next.attribution_unknown &&
            active.participant_id === next.participant_id &&
            active.participant_name === next.participant_name) return;
        if (!chunker) { currentBinding = {...next}; pendingBinding = undefined; return; }
        pendingBinding = {...next};
        applyPendingBind();
      },
      restart: () => this.create(track, meetingId, attemptId, pendingBinding ?? currentBinding, sink),
      suspend: () => {
        disableCapturing();
        port.postMessage({type: 'stop'});
      },
      stop: () => stopping ??= (async () => {
      track.removeEventListener('ended', onEnded);
      port.postMessage({type: 'stop'});
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([done, new Promise<void>((resolve) => {
        timer = setTimeout(() => { sink.error('capture_stop_timeout'); resolve(); }, 3000);
      })]);
      clearTimeout(timer);
      source.disconnect(); audioNode.disconnect(); port.close();
    })()};
    const onEnded = () => { void handle.stop(); };
    track.addEventListener('ended', onEnded, {once: true});
    source.connect(audioNode);
    // Output is silence. Capture input is this single track, never the common destination.
    audioNode.connect(this.context.destination);
    const timer = setTimeout(() => {
      sink.error('capture_initialization_timeout');
      failed(new Error('Capture initialization timed out'));
    }, 5000);
    try { await initialized; }
    catch (error) {
      source.disconnect(); audioNode.disconnect(); port.close();
      track.removeEventListener('ended', onEnded);
      throw error;
    } finally { clearTimeout(timer); }
    return handle;
  }

  async stop() {
    this.closed = true;
    clearTimeout(this.resumeTimer);
    this.context.removeEventListener('statechange', this.onClockState);
    // Let already requested worklet flushes run even when stop follows a pause.
    void this.context.resume().catch(() => {});
    await Promise.all([...this.captures.values()].map(async (entry) => {
      try { await (await entry).stop(); } catch { /* initialization already reported */ }
    }));
    this.captures.clear();
    await this.context.close();
  }
}
