import type {Frame, Page} from 'playwright';
import {AudioTransport} from '../src/transport.js';
import {KeyframeTransport, type KeyframeUploadMetadata} from './keyframe-transport.js';
import {installMeetCapture, MeetError, mergeKeyframeDiagnostics} from './meet.js';
import {installVideoTile, type VideoTilePatch} from './video-tile.js';

export type CaptureProvider = 'google_meet' | 'teams' | 'webex' | 'zoom';

export interface BrowserCaptureBootstrap {
  meeting_id: string;
  attempt_id: string;
  meeting_url: string;
  enable_keyframes?: boolean;
  invited_by: string | null;
  invited_by_name: string | null;
  meeting_title: string | null;
  default_locale: string;
  asr_language?: string;
}

export type PageCaptureSnapshot = ReturnType<Window['wortlautMeet']['inspect']>;

export const EMPTY_PARTICIPANT_SOURCES: PageCaptureSnapshot['participant_sources'] = {
  available: false,
  total: 0,
  truncated: false,
  sources: [],
};

export const EMPTY_SDP_SUMMARY: PageCaptureSnapshot['sdp'] = {
  descriptions: 0,
  audio_sections: 0,
  video_sections: 0,
  ssrc_count: 0,
  cname_count: 0,
  msid_count: 0,
};

/**
 * Shared transport, video-tile, capture-bridge, diagnostics-merge, and drain lifecycle
 * used across all four Playwright browser drivers (Meet, Teams, Webex, Zoom).
 */
export class BrowserCaptureSession {
  readonly transport: AudioTransport;
  readonly keyframes: KeyframeTransport;
  private initializeCapture?: () => Promise<void>;
  private pushVideoTile?: (patch: VideoTilePatch) => Promise<void>;

  constructor(
    private readonly page: Page,
    private readonly provider: CaptureProvider,
    private readonly bootstrap: BrowserCaptureBootstrap,
    api: string,
    credential: string,
    workerId: string,
    private readonly onError: (reason: string) => void,
    private readonly assets?: URL,
    private readonly targetFrame?: () => Frame | undefined,
  ) {
    const ingest = new URL(`/v1/attempts/${bootstrap.attempt_id}/audio`, api);
    if (!['https:', 'http:'].includes(ingest.protocol)) {
      throw new MeetError('invalid_ingest_url');
    }
    ingest.protocol = ingest.protocol === 'https:' ? 'wss:' : 'ws:';
    this.transport = new AudioTransport(ingest.href, credential, workerId, onError);
    this.keyframes = new KeyframeTransport(api, bootstrap.attempt_id, credential, workerId, {
      onHalted: () => {
        const target = this.targetFrame ? this.targetFrame() : this.page;
        void target?.evaluate(() => window.wortlautMeet?.haltKeyframes?.()).catch(() => {});
      },
    });
  }

  async prepare(): Promise<void> {
    this.pushVideoTile = await installVideoTile(
      this.page,
      this.provider,
      this.bootstrap.meeting_url,
      {
        locale: this.bootstrap.default_locale,
        invitedBy: this.bootstrap.invited_by_name ?? this.bootstrap.invited_by,
        meetingTitle: this.bootstrap.meeting_title,
        asrLanguage: this.bootstrap.asr_language ?? null,
      },
      this.targetFrame,
    );
    this.initializeCapture = await installMeetCapture(
      this.page,
      this.bootstrap as Parameters<typeof installMeetCapture>[1],
      {
        begin: (metadata) =>
          this.transport.control(metadata as Record<string, unknown> & {id: string}),
        bind: (metadata) =>
          this.transport.control(metadata as Record<string, unknown> & {id: string}),
        end: (metadata) =>
          this.transport.control(metadata as Record<string, unknown> & {id: string}),
        gap: (metadata) =>
          this.transport.control(metadata as Record<string, unknown> & {id: string}),
        chunk: (metadata, pcm) => this.transport.chunk(metadata, pcm),
        keyframe: (metadata, png) =>
          this.keyframes.enqueue(metadata as KeyframeUploadMetadata, png),
        error: (reason) => this.onError(reason),
      },
      this.assets,
      this.provider,
    );
    this.transport.connect();
  }

  async initialize(): Promise<void> {
    await this.initializeCapture?.();
  }

  async updateVideoTile(patch: VideoTilePatch): Promise<void> {
    await this.pushVideoTile?.(patch);
  }

  async stopAndDrain(target?: Frame | Page): Promise<boolean> {
    const evalTarget = target ?? (this.targetFrame ? this.targetFrame() : this.page);
    const ended = await evalTarget
      ?.evaluate(() => {
        window.wortlautVideoTile?.stop();
        return window.wortlautMeet?.stop();
      })
      .catch(() => false);
    const [audioDrained] = await Promise.all([
      this.transport.drain(),
      this.keyframes.drain(10000),
    ]);
    return audioDrained && ended === true;
  }

  mergeInspectState(
    state: PageCaptureSnapshot | undefined,
    overrides: {
      participation: string;
      reason: string;
      stopped: boolean;
      drained: boolean | null;
      ended?: boolean;
      defaultAudioClock?: boolean;
    },
  ) {
    return {
      ...state,
      capability: 'unverified' as const,
      participation: overrides.participation,
      reason: overrides.reason,
      stopped: overrides.stopped,
      ...(overrides.ended !== undefined ? {ended: overrides.ended} : {}),
      drained: overrides.drained,
      streams: state?.streams ?? 0,
      audio_samples: state?.audio_samples ?? 0,
      active_audio_samples: state?.active_audio_samples ?? 0,
      configured_speaker_slots: null,
      configured_share_slots: null,
      receiver_sources: state?.receiver_sources ?? [],
      participant_sources: state?.participant_sources ?? EMPTY_PARTICIPANT_SOURCES,
      data_channels: state?.data_channels ?? [],
      sdp: state?.sdp ?? EMPTY_SDP_SUMMARY,
      audio_clock: overrides.defaultAudioClock
        ? (state?.audio_clock ?? {state: 'unknown', total_interruptions: 0, interruptions: []})
        : state?.audio_clock,
      keyframes: mergeKeyframeDiagnostics(
        state?.keyframes,
        this.bootstrap.enable_keyframes,
        this.keyframes.stats(),
      ),
      ...(state?.media ? {media: state.media} : {}),
    };
  }
}
