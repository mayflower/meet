import {readFile} from 'node:fs/promises';
import type {Frame, Page} from 'playwright';
import type {CaptureSink} from '../src/capture.js';
import type {Chunk} from '../src/chunks.js';
import type {KeyframeDiagnostics} from '../src/keyframes.js';
import type {MeetBridgeMessage, MeetCaptureConfig} from '../src/meet-page.js';
import {isTeamsOrigin, teamsOrigins} from '../src/teams-url.js';
import {AudioTransport} from '../src/transport.js';
import {isZoomOrigin} from '../src/zoom-url.js';
import {KeyframeTransport, type KeyframeUploadMetadata} from './keyframe-transport.js';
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
  chat_intro?: string | null;
  bot_display_name?: string | null;
  meet?: {display_name?: string};
  teams?: {display_name?: string};
  webex?: {display_name?: string};
  webex_browser?: {display_name?: string};
  zoom?: {display_name?: string};
}

export class CaptureError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export type PageCaptureSnapshot = ReturnType<Window['meetCapture']['inspect']>;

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

export function mergeKeyframeDiagnostics(
  pageKf: KeyframeDiagnostics | undefined,
  enableKeyframes: boolean | undefined,
  transportStats: {uploaded: number; dropped_queue_full: number; dropped_opted_out: number},
): KeyframeDiagnostics {
  const base: KeyframeDiagnostics = pageKf ?? {
    capability: enableKeyframes === false ? 'disabled' : 'unverified',
    active_share: false,
    evaluated_ticks: 0,
    emitted: 0,
    uploaded: 0,
    dropped_unverified: 0,
    dropped_opted_out: 0,
    dropped_queue_full: 0,
  };
  return {
    ...base,
    uploaded: transportStats.uploaded,
    dropped_opted_out: base.dropped_opted_out + transportStats.dropped_opted_out,
    dropped_queue_full: base.dropped_queue_full + transportStats.dropped_queue_full,
  };
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export async function installMeetCapture(
  page: Page,
  bootstrap: Pick<
    BrowserCaptureBootstrap,
    | 'meeting_id'
    | 'attempt_id'
    | 'meeting_url'
    | 'enable_keyframes'
    | 'chat_intro'
    | 'bot_display_name'
    | 'meet'
    | 'teams'
    | 'webex'
    | 'webex_browser'
    | 'zoom'
  >,
  sink: CaptureSink,
  assets = new URL('../../dist/meet/', import.meta.url),
  provider: CaptureProvider = 'google_meet',
) {
  const bundle = await readFile(new URL('capture.js', assets), 'utf8');
  const active = new Set<string>();
  let captureFrame: Frame | undefined = provider !== 'webex' ? page.mainFrame() : undefined;
  await page.exposeBinding('meetCaptureBridge', (source, raw: MeetBridgeMessage) => {
    const url = new URL(source.frame.url());
    if (
      source.page !== page ||
      source.frame !== captureFrame ||
      (provider === 'webex'
        ? url.origin !== 'https://web.webex.com' ||
          !/^\/(?:meeting|guest-join-meeting)$/.test(url.pathname) ||
          url.search.includes('preload=true')
        : provider === 'teams'
          ? !isTeamsOrigin(url)
          : provider === 'zoom'
            ? !isZoomOrigin(url)
            : url.origin !== 'https://meet.google.com' ||
              url.pathname.replace(/^\/meet\//, '/') !==
                new URL(bootstrap.meeting_url).pathname.replace(/^\/meet\//, '/')) ||
      !raw ||
      raw.attempt_id !== bootstrap.attempt_id ||
      !['control', 'chunk', 'keyframe'].includes(raw.type)
    ) {
      throw new CaptureError('browser_bridge_rejected');
    }
    const metadata = raw.metadata;
    if (!metadata || JSON.stringify(metadata).length > 8192) {
      throw new CaptureError('browser_bridge_rejected');
    }
    const unsigned = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
    if (raw.type === 'keyframe') {
      if (
        bootstrap.enable_keyframes === false ||
        !unsigned(metadata.sequence) ||
        (metadata.sequence as number) >= 1000 ||
        typeof metadata.provider_source_id !== 'string' ||
        metadata.provider_source_id.length < 1 ||
        metadata.provider_source_id.length > 200 ||
        !metadata.provider_source_id.startsWith(`${provider}:${bootstrap.meeting_id}:`) ||
        typeof metadata.participant_id !== 'string' ||
        metadata.participant_id.length < 1 ||
        metadata.participant_id.length > 200 ||
        (metadata.participant_name != null &&
          (typeof metadata.participant_name !== 'string' ||
            metadata.participant_name.length > 200)) ||
        typeof metadata.captured_at !== 'string' ||
        !Number.isFinite(Date.parse(metadata.captured_at)) ||
        !unsigned(metadata.width) ||
        (metadata.width as number) < 1 ||
        (metadata.width as number) > 1280 ||
        !unsigned(metadata.height) ||
        (metadata.height as number) < 1 ||
        (metadata.height as number) > 720 ||
        typeof metadata.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(metadata.sha256) ||
        typeof raw.png !== 'string' ||
        raw.png.length < 16 ||
        raw.png.length > 2_097_156 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(raw.png)
      ) {
        throw new CaptureError('browser_bridge_rejected');
      }
      const png = Buffer.from(raw.png, 'base64');
      if (png.length < 8 || png.length > 1_572_864) {
        throw new CaptureError('browser_bridge_rejected');
      }
      sink.keyframe?.(metadata, png);
      return;
    }
    if (
      typeof metadata.stream_id !== 'string' ||
      !uuid.test(metadata.stream_id) ||
      typeof metadata.epoch !== 'string' ||
      !uuid.test(metadata.epoch)
    ) {
      throw new CaptureError('browser_bridge_rejected');
    }
    const key = `${metadata.stream_id}/${metadata.epoch}`;
    const validBinding = () =>
      (metadata.source_kind === 'speaker' || metadata.source_kind === 'share_audio') &&
      (metadata.attribution_unknown === true
        ? metadata.speaker_id === null &&
          metadata.participant_id == null &&
          metadata.participant_name == null
        : metadata.attribution_unknown === false &&
          (metadata.source_kind === 'share_audio'
            ? metadata.speaker_id === null ||
              (typeof metadata.speaker_id === 'string' &&
                metadata.speaker_id.length >= 1 &&
                metadata.speaker_id.length <= 200)
            : typeof metadata.speaker_id === 'string' &&
              metadata.speaker_id.length >= 1 &&
              metadata.speaker_id.length <= 200) &&
          (metadata.participant_id == null ||
            (typeof metadata.participant_id === 'string' &&
              metadata.participant_id.length >= 1 &&
              metadata.participant_id.length <= 200)) &&
          (metadata.participant_name == null ||
            (typeof metadata.participant_name === 'string' &&
              metadata.participant_name.length >= 1 &&
              metadata.participant_name.length <= 200))) &&
      typeof metadata.provider_source_id === 'string' &&
      metadata.provider_source_id.length <= 200 &&
      metadata.provider_source_id.startsWith(`${provider}:${bootstrap.meeting_id}:receiver:`);
    const binding = () =>
      metadata.meeting_id === bootstrap.meeting_id &&
      metadata.attempt_id === bootstrap.attempt_id &&
      metadata.sample_rate === 16000 &&
      metadata.channels === 1 &&
      metadata.encoding === 'pcm_s16le' &&
      validBinding();
    if (raw.type === 'control' && metadata.type === 'begin') {
      if (
        !binding() ||
        (active.size >= 64 && !active.has(key)) ||
        metadata.id !== `${bootstrap.attempt_id}/${key}/begin`
      ) {
        throw new CaptureError('browser_bridge_rejected');
      }
      active.add(key);
      sink.begin(metadata);
    } else if (raw.type === 'control' && metadata.type === 'bind') {
      if (
        !active.has(key) ||
        !validBinding() ||
        !unsigned(metadata.start_sample) ||
        (metadata.start_sample as number) < 1 ||
        metadata.id !== `${bootstrap.attempt_id}/${key}/${metadata.start_sample}/bind`
      ) {
        throw new CaptureError('browser_bridge_rejected');
      }
      sink.bind?.(metadata);
    } else if (raw.type === 'control' && metadata.type === 'end') {
      if (
        !active.has(key) ||
        !unsigned(metadata.final_sample) ||
        !Number.isSafeInteger(metadata.last_sequence) ||
        (metadata.last_sequence as number) < -1 ||
        metadata.id !== `${bootstrap.attempt_id}/${key}/end`
      ) {
        throw new CaptureError('browser_bridge_rejected');
      }
      active.delete(key);
      sink.end(metadata);
    } else if (raw.type === 'control' && metadata.type === 'gap') {
      if (
        !active.has(key) ||
        !unsigned(metadata.sequence) ||
        !unsigned(metadata.start_sample) ||
        !unsigned(metadata.sample_count) ||
        (metadata.sample_count as number) < 1 ||
        (metadata.sample_count as number) > 80000 ||
        metadata.final !== true ||
        metadata.reason !== 'capture_input_missing' ||
        metadata.id !== `${bootstrap.attempt_id}/${key}/${metadata.sequence}/gap`
      ) {
        throw new CaptureError('browser_bridge_rejected');
      }
      sink.gap(metadata);
    } else if (raw.type === 'chunk') {
      if (
        !active.has(key) ||
        !binding() ||
        !unsigned(metadata.sequence) ||
        !unsigned(metadata.start_sample) ||
        !unsigned(metadata.sample_count) ||
        (metadata.sample_count as number) < 1 ||
        (metadata.sample_count as number) > 80000 ||
        typeof raw.pcm !== 'string' ||
        raw.pcm.length > 213336 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(raw.pcm)
      ) {
        throw new CaptureError('browser_bridge_rejected');
      }
      const pcm = Buffer.from(raw.pcm, 'base64');
      if (pcm.length !== (metadata.sample_count as number) * 2) {
        throw new CaptureError('browser_bridge_rejected');
      }
      sink.chunk(metadata as Chunk, pcm);
    } else throw new CaptureError('browser_bridge_rejected');
  });
  const botDisplayName =
    bootstrap.bot_display_name ??
    bootstrap.meet?.display_name ??
    bootstrap.teams?.display_name ??
    bootstrap.webex_browser?.display_name ??
    bootstrap.webex?.display_name ??
    bootstrap.zoom?.display_name ??
    null;
  const config: MeetCaptureConfig = {
    meeting_id: bootstrap.meeting_id,
    attempt_id: bootstrap.attempt_id,
    meeting_url: bootstrap.meeting_url,
    provider,
    teams_origins: teamsOrigins,
    enable_keyframes: bootstrap.enable_keyframes,
    bot_display_name: botDisplayName,
  };
  // Only the small native hook belongs in every new document. The local WASM
  // bundle is loaded once in the main document, before clicking join.
  await page.addInitScript((config: MeetCaptureConfig) => {
    (globalThis as Record<string, unknown>).__name ??= (fn: unknown) => fn;
    const isZoomHost =
      location.protocol === 'https:' &&
      !location.port &&
      (location.hostname === 'zoom.us' || location.hostname.endsWith('.zoom.us'));
    if (
      config.provider === 'webex'
        ? location.origin !== 'https://web.webex.com' ||
          !/^\/(?:meeting|guest-join-meeting)$/.test(location.pathname)
        : config.provider === 'teams'
          ? window !== window.top || !config.teams_origins?.includes(location.origin)
          : config.provider === 'zoom'
            ? window !== window.top || !isZoomHost
            : window !== window.top ||
              location.origin !== 'https://meet.google.com' ||
              location.pathname.replace(/^\/meet\//, '/') !==
                new URL(config.meeting_url).pathname.replace(/^\/meet\//, '/')
    ) {
      // Diagnostics only: count peer connections that Meet creates in a
      // same-origin child frame, which the top-window capture never sees.
      if (config.provider === 'google_meet' && window !== window.top) {
        try {
          const top = window.top as unknown as {
            meetCaptureReceivers?: {frameConnections?: Set<RTCPeerConnection>};
          };
          const Native = window.RTCPeerConnection;
          if (top.meetCaptureReceivers && typeof Native === 'function') {
            top.meetCaptureReceivers.frameConnections ??= new Set();
            window.RTCPeerConnection = new Proxy(Native, {
              construct(target, args, newTarget) {
                const pc = Reflect.construct(target, args, newTarget) as RTCPeerConnection;
                top.meetCaptureReceivers?.frameConnections?.add(pc);
                return pc;
              },
            });
          }
        } catch {
          /* cross-origin frame */
        }
      }
      return;
    }
    window.meetCaptureConfig = config;
    const connections = new Set<RTCPeerConnection>(),
      received = new WeakSet<RTCRtpReceiver>();
    const encodedReserved = new WeakSet<RTCPeerConnection>();
    const receiverStreams = new WeakMap<RTCRtpReceiver, string[]>();
    const receiverMediaStreams = new WeakMap<RTCRtpReceiver, MediaStream>();
    const encodedFrameMeta = new WeakMap<
      RTCRtpReceiver,
      {ssrc: number | null; csrcs: number[]}
    >();
    const dataChannels = new Set<RTCDataChannel>();
    const hookedChannels = new WeakSet<RTCDataChannel>();
    const dataMessages: unknown[] = [];
    const dataSends: {channel: RTCDataChannel; data: unknown}[] = [];
    const remoteDescriptions: string[] = [];
    const pushDataMessage = (wrapped: unknown) => {
      if (window.meetCaptureReceivers.onDataMessage) {
        window.meetCaptureReceivers.onDataMessage(wrapped);
      } else if (dataMessages.length < 256) {
        dataMessages.push(wrapped);
      }
    };
    const attachDataChannel = (channel: RTCDataChannel) => {
      dataChannels.add(channel);
      if (hookedChannels.has(channel)) return;
      hookedChannels.add(channel);
      channel.addEventListener('message', (event) => {
        pushDataMessage({
          __meetChannel: channel.label || 'default',
          readyState: channel.readyState || 'open',
          data: event.data,
        });
      });
      if (typeof channel.send === 'function') {
        channel.send = new Proxy(channel.send, {
          apply(sendFn, sendThis, sendArgs) {
            let payload = sendArgs[0];
            if (window.meetCaptureReceivers.transformDataSend) {
              payload = window.meetCaptureReceivers.transformDataSend(channel, payload);
            } else if (dataSends.length < 64) {
              dataSends.push({channel, data: payload});
            }
            return Reflect.apply(sendFn, sendThis, [payload, ...sendArgs.slice(1)]);
          },
        });
      }
    };
    window.meetCaptureReceivers = {
      connections,
      received,
      encodedReserved,
      receiverStreams,
      receiverMediaStreams,
      encodedFrameMeta,
      dataChannels,
      dataMessages,
      dataSends,
      remoteDescriptions,
    };
    if (config.provider === 'google_meet') {
      // Unbranded Chromium lacks Google Chrome's Finch trial for Opus DRED/LACE
      // (`extensions=120` blocks carried inside RFC 2198 `audio/red` PT 63):
      // advertising Opus without `audio/red` keeps Meet on standard RFC 7587 Opus.
      for (const RtpEndpoint of [window.RTCRtpReceiver, window.RTCRtpSender]) {
        if (typeof RtpEndpoint?.getCapabilities === 'function') {
          RtpEndpoint.getCapabilities = new Proxy(RtpEndpoint.getCapabilities, {
            apply(fn, thisArg, capArgs) {
              const caps = Reflect.apply(fn, thisArg, capArgs) as RTCRtpCapabilities | null;
              if (
                caps &&
                String(capArgs[0]).toLowerCase() === 'audio' &&
                Array.isArray(caps.codecs)
              ) {
                const filtered = caps.codecs.filter(
                  (c) => c.mimeType.toLowerCase() !== 'audio/red',
                );
                if (filtered.length > 0) return {...caps, codecs: filtered};
              }
              return caps;
            },
          });
        }
      }
      if (typeof window.RTCRtpTransceiver?.prototype?.setCodecPreferences === 'function') {
        window.RTCRtpTransceiver.prototype.setCodecPreferences = new Proxy(
          window.RTCRtpTransceiver.prototype.setCodecPreferences,
          {
            apply(fn, thisArg: RTCRtpTransceiver, prefArgs) {
              if (Array.isArray(prefArgs[0])) {
                const filtered = prefArgs[0].filter(
                  (c: {mimeType?: string}) => c?.mimeType?.toLowerCase() !== 'audio/red',
                );
                if (filtered.length > 0) return Reflect.apply(fn, thisArg, [filtered]);
              }
              return Reflect.apply(fn, thisArg, prefArgs);
            },
          },
        );
      }
      // In Google Meet's WASM audio rollout (`forceEncodedAudioInsertableStreams: true`),
      // Meet consumes `receiver.createEncodedStreams().readable` in a Worker and plays
      // mixed audio via WebAudio without writing frames back to `writable`, starving
      // Chromium's per-receiver NetEq (`codecId: null`, `jitterBufferEmittedCount: 0`).
      // Tee cloned encoded frames into `writable` unless the caller writes back itself.
      const recvProto = window.RTCRtpReceiver?.prototype as
        | (RTCRtpReceiver & {
            createEncodedStreams?: () => {readable: ReadableStream; writable: WritableStream};
          })
        | undefined;
      const AudioFrameCtor = (
        window as unknown as {
          RTCEncodedAudioFrame?: new (frame: unknown) => unknown;
        }
      ).RTCEncodedAudioFrame;
      if (
        typeof recvProto?.createEncodedStreams === 'function' &&
        typeof AudioFrameCtor === 'function'
      ) {
        recvProto.createEncodedStreams = new Proxy(recvProto.createEncodedStreams, {
          apply(fn, thisArg: RTCRtpReceiver, streamArgs) {
            const orig = Reflect.apply(fn, thisArg, streamArgs) as {
              readable: ReadableStream;
              writable: WritableStream;
            };
            if (thisArg?.track?.kind !== 'audio') return orig;
            const netEqWriter = orig.writable.getWriter();
            let providerWritesBack = false;
            let passthroughConfirmed = false;
            let seenFrames = 0;
            let providerCancelled = false;
            let providerCtrl = null as ReadableStreamDefaultController | null;
            const providerReadable = new ReadableStream(
              {
                start(c) {
                  providerCtrl = c;
                },
                cancel() {
                  providerCancelled = true;
                },
              },
              {highWaterMark: 256},
            );
            const providerWritable = new WritableStream({
              async write(frame) {
                providerWritesBack = true;
                await netEqWriter.write(frame);
              },
              close() {
                return netEqWriter.close().catch(() => {});
              },
              abort(reason) {
                return netEqWriter.abort(reason).catch(() => {});
              },
            });
            void (async () => {
              const reader = orig.readable.getReader();
              try {
                while (true) {
                  const {value: frame, done} = await reader.read();
                  if (done) break;
                  seenFrames += 1;
                  try {
                    const meta = (
                      frame as {
                        getMetadata?: () => {
                          synchronizationSource?: number;
                          contributingSources?: number[];
                        };
                      }
                    )?.getMetadata?.();
                    if (meta) {
                      encodedFrameMeta.set(thisArg, {
                        ssrc:
                          typeof meta.synchronizationSource === 'number'
                            ? meta.synchronizationSource
                            : null,
                        csrcs: Array.isArray(meta.contributingSources)
                          ? meta.contributingSources.slice(0, 64)
                          : [],
                      });
                    }
                  } catch {
                    /* metadata optional */
                  }
                  let clone: unknown = null;
                  if (!providerWritesBack) {
                    try {
                      clone = new AudioFrameCtor(frame);
                    } catch {
                      clone = null;
                    }
                  }
                  if (
                    !providerCancelled &&
                    providerCtrl &&
                    (providerCtrl.desiredSize === null || providerCtrl.desiredSize > -256)
                  ) {
                    try {
                      providerCtrl.enqueue(frame);
                    } catch {
                      providerCancelled = true;
                    }
                  }
                  if (clone && !providerWritesBack) {
                    if (passthroughConfirmed) {
                      await netEqWriter.write(clone).catch(() => {});
                    } else {
                      const idx = seenFrames;
                      setTimeout(() => {
                        if (!providerWritesBack) {
                          if (idx >= 5) passthroughConfirmed = true;
                          void netEqWriter.write(clone).catch(() => {});
                        }
                      }, 15);
                    }
                  }
                }
                if (!providerCancelled) {
                  try {
                    providerCtrl?.close();
                  } catch {
                    /* already closed */
                  }
                }
              } catch {
                /* stream closed on peer teardown */
              } finally {
                try {
                  reader.releaseLock();
                } catch {
                  /* ignore */
                }
              }
            })();
            return {readable: providerReadable, writable: providerWritable};
          },
        });
      }
    }
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = new Proxy(Native, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget) as RTCPeerConnection;
        connections.add(pc);
        const pcCfg = args[0] as
          | (RTCConfiguration & {
              encodedInsertableStreams?: boolean;
              forceEncodedAudioInsertableStreams?: boolean;
            })
          | undefined;
        if (
          pcCfg?.encodedInsertableStreams === true ||
          pcCfg?.forceEncodedAudioInsertableStreams === true
        ) {
          encodedReserved.add(pc);
        }
        if (config.provider === 'google_meet' && typeof pc.createOffer === 'function') {
          pc.createOffer = new Proxy(pc.createOffer, {
            apply(fn, thisArg: RTCPeerConnection, offerArgs) {
              try {
                const caps = window.RTCRtpReceiver?.getCapabilities?.('audio')?.codecs ?? [];
                const noRed = caps.filter((c) => c.mimeType.toLowerCase() !== 'audio/red');
                if (noRed.length > 0 && typeof thisArg.getTransceivers === 'function') {
                  for (const tr of thisArg.getTransceivers()) {
                    if (
                      tr.receiver?.track?.kind === 'audio' &&
                      typeof tr.setCodecPreferences === 'function'
                    ) {
                      tr.setCodecPreferences(noRed);
                    }
                  }
                }
              } catch {
                /* preserve default offer if transceiver rejects codec preferences */
              }
              return Reflect.apply(fn, thisArg, offerArgs);
            },
          });
        }
        let lastRemoteSdp = '';
        const recordRemoteSdp = (sdp: unknown) => {
          if (
            typeof sdp === 'string' &&
            sdp.length > 0 &&
            sdp.length <= 524288 &&
            sdp !== lastRemoteSdp
          ) {
            lastRemoteSdp = sdp;
            if (remoteDescriptions.length < 64) remoteDescriptions.push(sdp);
            window.meetCaptureReceivers.onRemoteDescription?.(sdp);
          }
        };
        pc.setRemoteDescription = new Proxy(pc.setRemoteDescription, {
          apply(fn, thisArg, sdpArgs) {
            recordRemoteSdp(sdpArgs[0]?.sdp);
            return Reflect.apply(fn, thisArg, sdpArgs);
          },
        });
        pc.addEventListener('signalingstatechange', () => {
          recordRemoteSdp(pc.remoteDescription?.sdp);
        });
        pc.createDataChannel = new Proxy(pc.createDataChannel, {
          apply(fn, thisArg, channelArgs) {
            const channel = Reflect.apply(fn, thisArg, channelArgs) as RTCDataChannel;
            attachDataChannel(channel);
            return channel;
          },
        });
        pc.addEventListener('datachannel', (event) => {
          attachDataChannel(event.channel);
        });
        pc.addEventListener('track', (event) => {
          received.add(event.receiver);
          receiverStreams.set(
            event.receiver,
            event.streams.map((stream) => stream.id),
          );
          if (event.streams[0]) receiverMediaStreams.set(event.receiver, event.streams[0]);
          window.meetCaptureReceivers.observe?.(event.receiver, pc);
        });
        pc.addEventListener('connectionstatechange', () => {
          if (pc.connectionState === 'closed') connections.delete(pc);
        });
        return pc;
      },
    });
    if (config.provider !== 'google_meet' && typeof window.fetch === 'function') {
      window.fetch = new Proxy(window.fetch, {
        apply(fn, thisArg, fetchArgs) {
          const reqUrl =
            typeof fetchArgs[0] === 'string'
              ? fetchArgs[0]
              : ((fetchArgs[0] as Request)?.url ?? '');
          const result = Reflect.apply(fn, thisArg, fetchArgs) as Promise<Response>;
          result
            .then((res) => {
              const ct = res.headers?.get('content-type') ?? '';
              if (
                /json|protobuf|octet-stream|text\/plain/i.test(ct) ||
                /sync|roster|participant|locus|meeting|space/i.test(reqUrl)
              ) {
                res
                  .clone()
                  .arrayBuffer()
                  .then((buf) => {
                    if (buf.byteLength > 0 && buf.byteLength <= 262144) {
                      pushDataMessage({
                        __meetChannel: 'http:fetch',
                        readyState: 'open',
                        data: buf,
                      });
                    }
                  })
                  .catch(() => {});
              }
            })
            .catch(() => {});
          return result;
        },
      });
    }
    if (config.provider !== 'google_meet' && typeof window.WebSocket === 'function') {
      window.WebSocket = new Proxy(window.WebSocket, {
        construct(target, wsArgs, newTarget) {
          const ws = Reflect.construct(target, wsArgs, newTarget) as WebSocket;
          ws.addEventListener('message', (event) => {
            const d = event.data;
            if (
              (typeof d === 'string' && d.length > 0 && d.length <= 262144) ||
              ((d instanceof ArrayBuffer || ArrayBuffer.isView(d)) &&
                d.byteLength > 0 &&
                d.byteLength <= 262144)
            ) {
              pushDataMessage({__meetChannel: 'ws:signaling', readyState: 'open', data: d});
            }
          });
          return ws;
        },
      });
    }
    if (config.provider !== 'google_meet' && typeof XMLHttpRequest === 'function') {
      XMLHttpRequest.prototype.send = new Proxy(XMLHttpRequest.prototype.send, {
        apply(fn, thisArg: XMLHttpRequest, xhrArgs) {
          thisArg.addEventListener('load', () => {
            try {
              const rt = thisArg.responseType;
              if (rt === '' || rt === 'text') {
                const txt = thisArg.responseText;
                if (typeof txt === 'string' && txt.length > 0 && txt.length <= 262144) {
                  pushDataMessage({__meetChannel: 'http:xhr', readyState: 'open', data: txt});
                }
              } else if (rt === 'json' && thisArg.response && typeof thisArg.response === 'object') {
                const txt = JSON.stringify(thisArg.response);
                if (txt.length > 0 && txt.length <= 262144) {
                  pushDataMessage({__meetChannel: 'http:xhr', readyState: 'open', data: txt});
                }
              } else if (
                rt === 'arraybuffer' &&
                thisArg.response instanceof ArrayBuffer &&
                thisArg.response.byteLength > 0 &&
                thisArg.response.byteLength <= 262144
              ) {
                pushDataMessage({
                  __meetChannel: 'http:xhr',
                  readyState: 'open',
                  data: thisArg.response,
                });
              }
            } catch {}
          });
          return Reflect.apply(fn, thisArg, xhrArgs);
        },
      });
    }
    if (config.provider === 'zoom' && typeof window.Worker === 'function') {
      window.Worker = new Proxy(window.Worker, {
        construct(target, workerArgs, newTarget) {
          const worker = Reflect.construct(target, workerArgs, newTarget) as Worker;
          worker.addEventListener('message', (event) => {
            const d = event.data;
            if (!d) return;
            if (typeof d === 'string' && d.length > 0 && d.length <= 262144) {
              pushDataMessage({__meetChannel: 'worker:zoom', readyState: 'open', data: d});
            } else if (
              typeof d === 'object' &&
              !(d instanceof ArrayBuffer) &&
              !ArrayBuffer.isView(d)
            ) {
              try {
                const txt = JSON.stringify(d);
                if (txt.length > 2 && txt.length <= 262144) {
                  pushDataMessage({__meetChannel: 'worker:zoom', readyState: 'open', data: txt});
                }
              } catch {}
            }
          });
          return worker;
        },
      });
    }
  }, config);
  return async () => {
    const url = new URL(page.url());
    if (url.origin === 'https://accounts.google.com') {
      throw new CaptureError('auth_session_missing');
    }
    if (provider === 'webex') {
      if (url.origin !== new URL(bootstrap.meeting_url).origin) {
        throw new CaptureError('unexpected_browser_origin');
      }
      const frames = page
        .frames()
        .filter(
          (frame) =>
            /^https:\/\/web\.webex\.com\/(?:meeting|guest-join-meeting)(?:[?#]|$)/.test(
              frame.url(),
            ) && !frame.url().includes('preload=true'),
        );
      captureFrame = frames[frames.length - 1];
    } else if (provider === 'teams') {
      if (!isTeamsOrigin(url)) throw new CaptureError('unexpected_browser_origin');
    } else if (provider === 'zoom') {
      if (!isZoomOrigin(url)) throw new CaptureError('unexpected_browser_origin');
    } else if (
      url.origin !== 'https://meet.google.com' ||
      url.pathname.replace(/^\/meet\//, '/') !==
        new URL(bootstrap.meeting_url).pathname.replace(/^\/meet\//, '/')
    ) {
      throw new CaptureError('unexpected_browser_origin');
    }
    if (!captureFrame) throw new CaptureError('webex_frame_missing');
    await captureFrame.evaluate(bundle);
    await captureFrame.waitForFunction(
      () => window.meetCapture?.inspect().capture_ready || window.meetCapture?.inspect().reason,
      undefined,
      {timeout: 10000},
    );
    const state = await captureFrame.evaluate(() => window.meetCapture.inspect());
    if (state.reason) throw new CaptureError(state.reason);
  };
}

/**
 * Shared transport, video-tile, capture-bridge, diagnostics-merge, and drain lifecycle
 * used across all four Playwright browser drivers (Meet, Teams, Webex, Zoom).
 */
export function toAttemptDiagnostics(
  state: {
    capability?: unknown;
    streams?: unknown;
    configured_speaker_slots?: unknown;
    configured_share_slots?: unknown;
    audio_samples?: unknown;
    active_audio_samples?: unknown;
    receiver_sources?: unknown;
    participant_sources?: unknown;
    data_channels?: unknown;
    sdp?: unknown;
    audio_clock?: unknown;
    keyframes?: unknown;
    media?: unknown;
    stopped?: unknown;
    drained?: unknown;
  },
  fallbackKeyframes: KeyframeDiagnostics,
  options?: {final?: boolean; previous?: Record<string, unknown>},
): Record<string, unknown> {
  const media = state.media ?? (options?.final ? options.previous?.media : undefined);
  return {
    capability: state.capability,
    streams: state.streams,
    configured_speaker_slots: state.configured_speaker_slots,
    configured_share_slots: state.configured_share_slots,
    audio_samples: state.audio_samples,
    active_audio_samples: state.active_audio_samples ?? 0,
    receiver_sources: state.receiver_sources,
    participant_sources: state.participant_sources,
    data_channels: state.data_channels ?? [],
    sdp: state.sdp ?? EMPTY_SDP_SUMMARY,
    audio_clock: state.audio_clock,
    keyframes:
      state.keyframes ?? (options?.final ? options.previous?.keyframes : undefined) ?? fallbackKeyframes,
    ...(media ? {media} : {}),
    drained: options?.final ? state.drained : state.stopped ? state.drained : null,
  };
}

/**
 * Bounded retry tracker for non-critical post-join UI tasks (video, chat intro, roster).
 */
export class InCallBootstrapTracker {
  private readonly done = new Set<string>();
  private readonly counts = new Map<string, number>();

  isDone(task: string): boolean {
    return this.done.has(task);
  }

  attempts(task: string): number {
    return this.counts.get(task) ?? 0;
  }

  markDone(task: string): void {
    this.done.add(task);
  }

  async run(task: string, maxAttempts: number, fn: () => Promise<boolean>): Promise<boolean> {
    if (this.done.has(task)) return true;
    const prev = this.counts.get(task) ?? 0;
    if (prev >= maxAttempts) return false;
    this.counts.set(task, prev + 1);
    const completed = await fn();
    if (completed) this.done.add(task);
    return completed;
  }
}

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
      throw new CaptureError('invalid_ingest_url');
    }
    ingest.protocol = ingest.protocol === 'https:' ? 'wss:' : 'ws:';
    this.transport = new AudioTransport(ingest.href, credential, workerId, onError);
    this.keyframes = new KeyframeTransport(api, bootstrap.attempt_id, credential, workerId, {
      onHalted: () => {
        const target = this.targetFrame ? this.targetFrame() : this.page;
        void target?.evaluate(() => window.meetCapture?.haltKeyframes?.()).catch(() => {});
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
      this.bootstrap,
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

  /**
   * Verify that no live outbound audio track or non-virtual video track is active on any
   * peer connection before requesting admission.
   */
  async assertNoOutboundMedia(errorReason: string, target?: Frame | Page): Promise<void> {
    const evalTarget = target ?? (this.targetFrame ? this.targetFrame() : this.page);
    const offending = await evalTarget
      ?.evaluate(() => {
        const issuedVirtualTracks = window.meetVideoTile?.getSnapshot?.().issuedVirtualTracks ?? 0;
        for (const pc of window.meetCaptureReceivers?.connections ?? []) {
          for (const sender of pc.getSenders()) {
            const track = sender.track as
              | (MediaStreamTrack & {__meetVirtualVideo?: boolean})
              | null;
            if (!track || track.readyState !== 'live' || !track.enabled) continue;
            const settings = track.getSettings?.() ?? {};
            const ctor = track.constructor?.name ?? '';
            if (track.kind === 'audio') {
              return {
                kind: track.kind,
                ctor,
                hasGroupId: Boolean(settings.groupId),
                virtual: false,
                issuedVirtualTracks,
              };
            }
            if (track.__meetVirtualVideo) continue;
            // Web clients with a WebWorker/WASM video pipeline (notably Zoom) re-encode our
            // sealed virtual camera via MediaStreamTrackGenerator or canvas.captureStream(),
            // creating a derived synthetic video track without a hardware groupId.
            const isSyntheticDerivedVideo =
              track.kind === 'video' &&
              issuedVirtualTracks > 0 &&
              !settings.groupId &&
              (ctor === 'CanvasCaptureMediaStreamTrack' ||
                ctor === 'MediaStreamTrackGenerator' ||
                !settings.deviceId ||
                settings.deviceId === track.label);
            if (isSyntheticDerivedVideo) {
              continue;
            }
            return {
              kind: track.kind,
              ctor,
              hasGroupId: Boolean(settings.groupId),
              virtual: false,
              issuedVirtualTracks,
            };
          }
        }
        return null;
      })
      .catch(() => null);
    if (offending) {
      console.warn(`Outbound media rejected (${errorReason}):`, offending);
      throw new CaptureError(errorReason);
    }
  }

  async stopAndDrain(target?: Frame | Page): Promise<boolean> {
    const evalTarget = target ?? (this.targetFrame ? this.targetFrame() : this.page);
    const ended = await evalTarget
      ?.evaluate(() => {
        window.meetVideoTile?.stop();
        return window.meetCapture?.stop();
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
