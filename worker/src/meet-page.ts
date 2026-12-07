import {isTeamsOrigin} from './teams-url.js';
import {isZoomOrigin} from './zoom-url.js';
import {AudioCapture, type AudioClock, type CaptureSink} from './capture.js';
import type {Binding, Chunk} from './chunks.js';
import {ScreenShareKeyframeSampler, type KeyframeDiagnostics} from './keyframes.js';
import {
  ChatControlState,
  isChatOptOutMessage,
  parseChatPauseCommand,
  validCsi,
} from './capture-core/chat-control-state.js';
import {
  type DataChannelSnapshot,
  type DataIngestCallbacks,
  extractDomParticipantName,
  extractZoomShareBannerPresenter,
  type ParticipantSourcesSnapshot,
  parseAttrCsi,
  recentRtpSources,
  type ResolvedAudioBinding,
  type SdpSnapshot,
  type ShareResolution,
  type ShareVideoCandidate,
  SourceBindingRegistry,
} from './capture-core/source-binding-registry.js';
import resamplerSource from '@alexanderolsen/libsamplerate-js/dist/libsamplerate.worklet.js?raw';
import pcmSource from '../public/pcm-worklet.js?raw';
import encodedObserverSource from '../public/encoded-audio-observer.js?raw';

export type MeetCaptureConfig = {meeting_id: string; attempt_id: string; meeting_url: string;
  provider?: 'google_meet' | 'webex' | 'teams' | 'zoom'; teams_origins?: string[];
  enable_keyframes?: boolean; bot_display_name?: string | null};
export type MeetBridgeMessage = {attempt_id: string; type: 'control' | 'chunk' | 'keyframe';
  metadata: Record<string, unknown>; pcm?: string; png?: string};

declare global {
  interface Window {
    meetCaptureConfig: MeetCaptureConfig;
    meetCaptureBridge: (message: MeetBridgeMessage) => Promise<void>;
    meetCaptureReceivers: {connections: Set<RTCPeerConnection>; received: WeakSet<RTCRtpReceiver>;
      encodedReserved: WeakSet<RTCPeerConnection>;
      receiverStreams?: WeakMap<RTCRtpReceiver, string[]>;
      receiverMediaStreams?: WeakMap<RTCRtpReceiver, MediaStream>;
      encodedFrameMeta?: WeakMap<RTCRtpReceiver, {ssrc: number | null; csrcs: number[]}>;
      dataChannels?: Set<RTCDataChannel>;
      dataMessages?: unknown[];
      dataSends?: {channel: RTCDataChannel; data: unknown}[];
      onDataMessage?: (data: unknown) => void;
      transformDataSend?: (channel: RTCDataChannel, data: unknown) => unknown;
      remoteDescriptions?: string[];
      frameConnections?: Set<RTCPeerConnection>;
      onRemoteDescription?: (sdp: string) => void;
      observe?: (receiver: RTCRtpReceiver, pc: RTCPeerConnection) => void;
      isReceiverOptedOut?: (receiver: RTCRtpReceiver) => boolean};
    meetCapture: {stop: () => Promise<boolean>; inspect: () => MeetCaptureState & {audio_clock: AudioClock};
      haltKeyframes?: () => void;
      syncOptedOut?: (items: string[]) => boolean};
  }
}

// Cumulative WebRTC receive counters, read from getStats(). They separate
// "the SFU sent no audio" from "audio arrived but was not decoded" and from
// "decoded audio never reached the capture worklet".
export type InboundAudioStats = {packets_received: number; bytes_received: number; packets_lost: number;
  jitter_buffer_emitted_count: number; total_samples_received: number; concealed_samples: number;
  silent_concealed_samples: number; total_audio_energy: number; audio_level: number | null;
  last_packet_ms_ago: number | null; codec: string | null};

export type MediaState = {
  peer_connections: {connection_state: string; ice_connection_state: string; dtls_state: string | null;
    selected_pair_state: string | null; selected_pair_bytes_received: number | null;
    in_frame: boolean; audio_receivers: number; inbound_audio_packets: number}[];
  // meet_foreign_tracks: live audio tracks Meet plays that no captured
  // (top-window) peer connection receives.
  audio_elements: {meet_total: number; meet_playing: number; meet_muted: number;
    meet_foreign_tracks: number; keepalive_total: number; keepalive_playing: number};
  frames: number;
  stats_age_ms: number | null;
};

type MeetCaptureState = {streams: number; audio_samples: number; active_audio_samples: number;
  reason: string; capture_ready: boolean; stopped: boolean; drained: boolean;
  receiver_sources: Record<string, unknown>[];
  participant_sources: ParticipantSourcesSnapshot;
  data_channels: DataChannelSnapshot[];
  sdp: SdpSnapshot;
  keyframes: KeyframeDiagnostics;
  media?: MediaState};

type EncodedEvidence = {state: 'unsupported' | 'failed' | 'waiting_frames' | 'observing' |
  'metadata_unavailable' | 'provider_transform' | 'provider_reserved' | 'replaced' | 'stopped';
  frame_count: number; last_frame: Record<string, unknown> | null};
type EncodedObservation = {id: number; pc: RTCPeerConnection; transform?: RTCRtpScriptTransform;
  requestedAt?: number; waitingSince?: number; evidence: EncodedEvidence};

// The small receiver hook runs before Meet; this bundle is loaded before join. It has no backend
// credentials, provider login cookies, API URL or direct backend connection.
const config = window.meetCaptureConfig;
if (config.provider === 'webex'
  ? location.origin === 'https://web.webex.com' && /^\/(?:meeting|guest-join-meeting)$/.test(location.pathname) &&
    !location.search.includes('preload=true')
  : config.provider === 'teams' ? window === window.top && isTeamsOrigin(new URL(location.href))
  : config.provider === 'zoom' ? window === window.top && isZoomOrigin(new URL(location.href))
  : window === window.top && location.origin === 'https://meet.google.com' &&
    location.pathname.replace(/^\/meet\//, '/') === new URL(config.meeting_url).pathname.replace(/^\/meet\//, '/')) install(config);

function install(config: MeetCaptureConfig) {
  const keyframesEnabled = config.enable_keyframes !== false;
  const state: MeetCaptureState = {streams: 0, audio_samples: 0, active_audio_samples: 0,
    reason: '', stopped: false, capture_ready: false, drained: false, receiver_sources: [],
    participant_sources: {available: false, total: 0, truncated: false, sources: []},
    data_channels: [],
    sdp: {descriptions: 0, audio_sections: 0, video_sections: 0, ssrc_count: 0, cname_count: 0, msid_count: 0},
    keyframes: {
      capability: keyframesEnabled ? 'unverified' : 'disabled',
      active_share: false,
      evaluated_ticks: 0,
      emitted: 0,
      uploaded: 0,
      dropped_unverified: 0,
      dropped_opted_out: 0,
      dropped_queue_full: 0,
    }};
  let trustedPolicy: {createScriptURL: (url: string) => unknown} | undefined;
  function toWorkerScriptUrl(url: string): string {
    const tt = (window as unknown as {
      trustedTypes?: {
        createPolicy?: (
          name: string,
          rules: {createScriptURL: (s: string) => string},
        ) => {createScriptURL: (s: string) => unknown};
      };
    }).trustedTypes;
    if (!tt?.createPolicy) return url;
    if (!trustedPolicy) {
      for (const name of [
        '@msstream/azuremediaplayer#worker-noop',
        '@msstream/azuremediaplayer#noop',
        'dompurify',
        'default',
      ]) {
        try {
          trustedPolicy = tt.createPolicy(name, {createScriptURL: (s: string) => s});
          break;
        } catch {
          // try next allowed policy name
        }
      }
    }
    return (trustedPolicy ? trustedPolicy.createScriptURL(url) : url) as string;
  }

  // The pinned modules travel in this local bundle. Blob URLs never resolve
  // to Google or a CDN and are subject to the page's actual CSP.
  const modules = [resamplerSource, pcmSource].map((source) =>
    URL.createObjectURL(new Blob([source], {type: 'application/javascript'})));
  const capture = new AudioCapture({
    resampler: modules[0],
    pcm: modules[1],
    createWorker: (sampleRate: number) => {
      const patchedResampler = resamplerSource
        .replace('"AudioWorkletGlobalScope"===globalThis.constructor.name', 'true')
        .replace(/export\{[^}]+\};?\s*$/, '');
      const shim = `
        globalThis.sampleRate = ${Number(sampleRate) || 48000};
        globalThis.currentFrame = 0;
        let instance = null;
        globalThis.AudioWorkletProcessor = class {
          constructor() {
            this.port = {
              postMessage: (msg, transfer) => self.postMessage(msg, transfer || []),
              onmessage: null,
            };
          }
        };
        globalThis.registerProcessor = (_name, cls) => { instance = new cls(); };
        self.onmessage = (event) => {
          const data = event.data;
          if (data && data.type === '__process') {
            const ch = data.samples;
            const len = ch ? ch.length : 128;
            if (typeof data.currentFrame === 'number') globalThis.currentFrame = data.currentFrame;
            instance?.process(ch ? [[ch]] : [[]], [[new Float32Array(len)]], {capturing: [data.capturing]});
            globalThis.currentFrame += len;
            return;
          }
          instance?.port?.onmessage?.(event);
        };
      `;
      const blobUrl = URL.createObjectURL(
        new Blob([shim, '\n', patchedResampler, '\n', pcmSource], {type: 'application/javascript'}),
      );
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
      return new Worker(toWorkerScriptUrl(blobUrl));
    },
  });

  const {connections, received, encodedReserved, receiverStreams, receiverMediaStreams, encodedFrameMeta} =
    window.meetCaptureReceivers;
  const chatState = new ChatControlState(config.bot_display_name);
  const registry = new SourceBindingRegistry(config.provider ?? 'google_meet', config.bot_display_name);
  const rosterLookup = registry.asRosterLookup();
  const unmuteHookedTracks = new WeakSet<MediaStreamTrack>();
  const seenDomChatElements = new WeakMap<Element, string>();
  const sources = new Map<RTCRtpReceiver, {id: string; track?: MediaStreamTrack; recovered?: boolean; silentSamples?: number}>();
  const sourceLastVoicedAt = new Map<string, number>();
  const lastResolvedBindings = new WeakMap<RTCRtpReceiver, ResolvedAudioBinding>();
  let liveDomCount = 0;
  let everSawDomParticipants = false;

  function syncVideoTileFromChat() {
    window.meetVideoTile?.update({
      paused: chatState.paused,
      ...(chatState.optedOutCount > 0 ? {optedOut: chatState.getOptedOutList(64)} : {}),
    });
  }

  function applyPauseState(nextPaused: boolean, senderId?: string | null, senderName?: string | null): boolean {
    if (!chatState.applyPauseState(nextPaused, senderId, senderName, capture.nowUtc(), rosterLookup)) {
      return false;
    }
    capture.setMuted(nextPaused);
    if (nextPaused) {
      teardownProbeVideo();
      state.keyframes.active_share = false;
    }
    syncVideoTileFromChat();
    return true;
  }

  function recordOptOutAuthor(senderId?: string | null, senderName?: string | null): boolean {
    const added = chatState.recordOptOutAuthor(senderId, senderName, rosterLookup);
    if (added) syncVideoTileFromChat();
    return added;
  }

  function isParticipantOptedOut(participantId?: string | null, participantName?: string | null): boolean {
    return chatState.isParticipantOptedOut(participantId, participantName, rosterLookup);
  }

  function collectWebexLiveAudio(): {liveSsrcs: number[]; voicedSsrcs: number[]} {
    const now = performance.now();
    const voicedSet = new Set<number>();
    const allLiveCandidates: {ssrc: number; ts: number}[] = [];
    let maxTs = -Infinity;
    for (const pc of connections) {
      if (pc.connectionState === 'closed') continue;
      for (const receiver of pc.getReceivers()) {
        if (!received.has(receiver) || receiver.track?.kind !== 'audio' || receiver.track.readyState !== 'live') {
          continue;
        }
        const srcEntry = sources.get(receiver);
        const pcmVoiced = Boolean(srcEntry && now - (sourceLastVoicedAt.get(srcEntry.id) ?? -Infinity) <= 900);
        for (const item of receiver.getSynchronizationSources()) {
          if (!validCsi(item.source)) continue;
          const ts = typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) ? item.timestamp : 0;
          if (ts > maxTs) maxTs = ts;
          allLiveCandidates.push({ssrc: item.source, ts});
          const rtpVoiced = typeof item.audioLevel === 'number' && item.audioLevel > 0.01;
          if (pcmVoiced || rtpVoiced) voicedSet.add(item.source);
        }
      }
    }
    const liveSsrcs = [
      ...new Set(
        allLiveCandidates
          .filter((c) => !Number.isFinite(maxTs) || maxTs <= 0 || maxTs - c.ts <= 600)
          .map((c) => c.ssrc),
      ),
    ];
    return {liveSsrcs, voicedSsrcs: [...voicedSet]};
  }

  function updateWebexActiveSpeakerBindings(): boolean {
    if (config.provider !== 'webex') return false;
    const {liveSsrcs, voicedSsrcs} = collectWebexLiveAudio();
    return registry.updateWebexActiveSpeakerBindings(liveSsrcs, voicedSsrcs, performance.now());
  }

  function isKnownAudioParticipant(devId: string): boolean {
    for (const [rcv] of sources) {
      if (lastResolvedBindings.get(rcv)?.signaled_participant_id === devId) return true;
    }
    return false;
  }

  const dataIngestCallbacks: DataIngestCallbacks = {
    onBeforeScan: () => {
      scanDomParticipants();
    },
    onOptOut: (senderId, senderName) => recordOptOutAuthor(senderId, senderName),
    onPauseCommand: (paused, senderId, senderName) => applyPauseState(paused, senderId, senderName),
    onParticipantsUpdated: () => {
      chatState.syncOptOutCrossLinks(rosterLookup);
      void inspectReceivers();
    },
    isKnownAudioParticipant,
    getWebexLiveAudio: collectWebexLiveAudio,
    nowPerf: () => performance.now(),
  };

  function scanDomChatOptOut(): boolean {
    if (!document.body) return false;
    let updated = false;

    const handleDomChatEntry = (
      el: Element,
      candidateText: string,
      rawText: string,
      authorId: string | null,
      authorName: string | null,
    ) => {
      if (isChatOptOutMessage(candidateText) || isChatOptOutMessage(rawText)) {
        if (recordOptOutAuthor(authorId, authorName)) updated = true;
      }
      const prevSeen = seenDomChatElements.get(el);
      if (prevSeen === candidateText) return;
      seenDomChatElements.set(el, candidateText);

      const pauseCmd = parseChatPauseCommand(candidateText) ?? parseChatPauseCommand(rawText);
      if (pauseCmd) {
        if (applyPauseState(pauseCmd === 'pause', authorId, authorName)) {
          updated = true;
        }
      }
    };

    const chatItems = document.querySelectorAll(
      '[data-message-text], [data-sender-name], ' +
      '[data-tid="chat-pane-item"], [data-tid="chat-pane-message"], ' +
      '[role="alert"][data-sender-name], [aria-live] [data-message-text], ' +
      '.chat-item__container, .new-chat-message__container, .chat-message__text-box, ' +
      '[class*="chat-message"], [class*="chatMessage"], [class*="message-item"]'
    );
    let lastKnownSenderName: string | null = null;
    let lastKnownSenderId: string | null = null;
    for (const el of Array.from(chatItems).slice(0, 128)) {
      const explicitSenderId = (
        el.getAttribute('data-sender-id') ??
        el.getAttribute('data-participant-id') ??
        el.getAttribute('data-user-id') ??
        el.closest('[data-sender-id], [data-participant-id]')?.getAttribute('data-sender-id') ??
        el.closest('[data-sender-id], [data-participant-id]')?.getAttribute('data-participant-id') ??
        ''
      ).trim() || null;
      const senderSelector =
        '[data-sender-name], [data-tid="message-author-name"], [data-tid="chat-message-author"], ' +
        '.chat-item__sender, .new-chat-message__sender, [class*="sender-name"], [class*="senderName"], [class*="author-name"]';
      const itemContainer =
        el.parentElement?.closest(
          '[data-tid="chat-pane-item"], .chat-item__container, .chat-item__chat-info, .new-chat-message__container, ' +
          '[class*="chat-message"], [class*="chatMessage"], [class*="message-item"]'
        ) ??
        (el.parentElement &&
        el.parentElement !== document.body &&
        el.parentElement.querySelectorAll(
          '[data-tid="chat-pane-message"], .chat-message__text-box, .chat-message__text-content, [data-message-text]'
        ).length <= 1
          ? el.parentElement
          : null);
      const senderNode = el.querySelector(senderSelector) ?? itemContainer?.querySelector(senderSelector) ?? null;
      const explicitSenderName = (
        el.getAttribute('data-sender-name') ??
        el.closest('[data-sender-name]')?.getAttribute('data-sender-name') ??
        senderNode?.getAttribute('data-sender-name') ??
        senderNode?.textContent ??
        ''
      ).trim() || null;
      if (chatState.resolveSender(explicitSenderId, explicitSenderName, rosterLookup).rejected) {
        lastKnownSenderName = null;
        lastKnownSenderId = null;
        continue;
      }
      if (explicitSenderName) lastKnownSenderName = explicitSenderName;
      if (explicitSenderId) lastKnownSenderId = explicitSenderId;
      const msgNode = el.querySelector(
        '[data-message-text], [data-tid="chat-pane-message"], .chat-message__text-content, .new-chat-message__text-box, [class*="message-text"], [class*="messageText"]'
      );
      const rawText = (
        el.getAttribute('data-message-text') ??
        msgNode?.getAttribute('data-message-text') ??
        msgNode?.textContent ??
        el.textContent ??
        ''
      ).trim();
      if (!rawText) continue;
      let candidateText = rawText;
      const authorName = explicitSenderName ?? lastKnownSenderName;
      const authorId = explicitSenderId ?? lastKnownSenderId;
      if (authorName && candidateText.startsWith(authorName)) {
        candidateText = candidateText.slice(authorName.length).replace(/^[\s•·:,-]+/, '').replace(/^\d{1,2}:\d{2}(?:\s*[AP]M)?[\s•·:,-]*/i, '').trim();
      }
      handleDomChatEntry(el, candidateText, rawText, authorId, authorName);
    }
    for (const msgEl of Array.from(document.querySelectorAll('[data-message-id]')).slice(0, 128)) {
      const msgText = (
        msgEl.querySelector('[jsname="dTKtvb"]')?.textContent ??
        msgEl.textContent ??
        ''
      ).trim();
      if (!msgText || (!isChatOptOutMessage(msgText) && !parseChatPauseCommand(msgText))) {
        continue;
      }
      let senderName: string | null = null;
      let cur: Element | null = msgEl.parentElement;
      for (let depth = 0; depth < 5 && cur && cur !== document.body; depth++) {
        if (cur.children.length >= 2 && !cur.children[0].contains(msgEl)) {
          const headerEl = cur.children[0];
          const rawHeader = (
            headerEl.children.length >= 2
              ? headerEl.children[0].textContent
              : headerEl.textContent?.replace(/\s*\d{1,2}:\d{2}(?:\s*[AP]M)?$/i, '')
          )?.trim() || '';
          if (rawHeader && rawHeader.length <= 120) {
            senderName = rawHeader;
            break;
          }
        }
        cur = cur.parentElement;
      }
      if (senderName && chatState.isIgnoredName(senderName)) continue;
      handleDomChatEntry(msgEl, msgText, msgText, null, senderName);
    }
    for (const toastEl of Array.from(document.querySelectorAll('[data-key^="notification-"]')).slice(0, 32)) {
      for (const pair of Array.from(toastEl.querySelectorAll('div'))) {
        if (
          pair.children.length === 2 &&
          pair.children[0].children.length === 0 &&
          pair.children[1].children.length === 0
        ) {
          const senderName = (pair.children[0].textContent ?? '').trim();
          const msgText = (pair.children[1].textContent ?? '').trim();
          if (!senderName || !msgText || chatState.isIgnoredName(senderName)) continue;
          handleDomChatEntry(pair, msgText, msgText, null, senderName);
        }
      }
    }
    return updated;
  }

  function scanDomParticipants(): boolean {
    if (!document.body) return false;
    let updated = false;
    const seenLiveDom = new Set<string>();
    const nodes = document.querySelectorAll(
      '[data-participant-id], [data-requested-participant-id], [data-member-id], ' +
      '[data-endpoint-id], [data-user-id], [data-tid*="roster"], [data-tid*="video-tile"], ' +
      '[data-tid*="share"], [data-cid*="screen-sharing"], [data-cid="calling-participant-stream"], ' +
      '[role="listitem"][data-participant-id], [role="listitem"][data-member-id], ' +
      '.participants-li[data-participants-row]'
    );
    for (const el of Array.from(nodes).slice(0, 256)) {
      const explicitId = (
        el.getAttribute('data-participant-id') ??
        el.getAttribute('data-member-id') ??
        el.getAttribute('data-endpoint-id') ??
        el.getAttribute('data-user-id') ?? ''
      ).trim();
      const requestedId = (el.getAttribute('data-requested-participant-id') ?? '').trim();
      if (explicitId && requestedId && explicitId !== requestedId) {
        continue;
      }
      const rawId = explicitId || requestedId;
      const isRequestedViewportOnly = !explicitId && Boolean(requestedId);
      const zoomRowLabel = el.hasAttribute('data-participants-row')
        ? (el.getAttribute('aria-label') || el.textContent || '')
        : '';
      const hasMeetPresentationMarker =
        config.provider === 'google_meet' &&
        (Array.from(el.querySelectorAll('.google-symbols, .material-icons, .google-material-icons'))
          .slice(0, 12)
          .some((ic) => /^(?:present_to_all|screen_share)$/.test((ic.textContent || '').trim())) ||
          /\((?:Presentation|Präsentation)\)|['’]s\s+presentation\b|\bPräsentation\s+von\b|\bis\s+presenting\b|\bpräsentiert\b/i.test(
            `${el.getAttribute('aria-label') ?? ''} ${(el.textContent ?? '').slice(0, 240)}`,
          ));
      const isScreencastTile =
        (rawId !== '' && registry.meetScreencastParent.has(rawId)) ||
        hasMeetPresentationMarker ||
        el.getAttribute('data-is-screencast') === 'true' ||
        el.hasAttribute('data-screencast') ||
        el.getAttribute('data-is-presentation') === 'true' ||
        /^screensharing$/i.test(el.getAttribute('data-stream-type') ?? '') ||
        el.getAttribute('data-type') === 'screen-sharing' ||
        Boolean(
          el.querySelector(
            '[data-is-screencast="true"], [data-is-presentation="true"], [data-type="screen-sharing"], [data-stream-type="ScreenSharing"]',
          ),
        ) ||
        Boolean(el.closest('[data-is-screencast="true"], [data-is-presentation="true"]')) ||
        /screen-share|stage-share|sharing-stage|application-sharing|screen-sharing/i.test(
          `${el.getAttribute('data-tid') ?? ''} ${el.getAttribute('data-cid') ?? ''}`,
        );
      const mediaElements = Array.from(
        el.querySelectorAll('audio:not([data-meet-keepalive]), video:not([data-meet-keyframe-probe])'),
      ).slice(0, 8);
      const hasVirtualSelfVideo = mediaElements.some((media) => {
        const ownerTile = media.closest(
          '[data-participant-id], [data-requested-participant-id], [data-member-id], ' +
          '[data-endpoint-id], [data-user-id], [data-tid*="video-tile"], [data-cid="calling-participant-stream"]'
        );
        if (ownerTile && ownerTile !== el) return false;
        const src = (media as HTMLMediaElement).srcObject;
        return src instanceof MediaStream && src.getTracks().some(
          (t) => Boolean((t as MediaStreamTrack & {__meetVirtualVideo?: boolean}).__meetVirtualVideo),
        );
      });
      const selfNameSub = el.querySelector('[data-self-name]');
      const selfNameBelongsHere = Boolean(
        selfNameSub &&
        (!selfNameSub.closest('[data-participant-id], [data-requested-participant-id], [data-member-id], [data-endpoint-id], [data-user-id]') ||
          selfNameSub.closest('[data-participant-id], [data-requested-participant-id], [data-member-id], [data-endpoint-id], [data-user-id]') === el),
      );
      const isSelfTile = el.hasAttribute('data-self-name') ||
        selfNameBelongsHere ||
        /\((?:Me|Ich)\)/i.test(zoomRowLabel) ||
        hasVirtualSelfVideo;
      const rawDomName = extractDomParticipantName(el);
      if (isSelfTile || (!isRequestedViewportOnly && registry.isIgnoredName(rawDomName))) {
        if (rawId && registry.markIgnoredParticipant(rawId)) {
          updated = true;
        }
        continue;
      }
      if (rawId && registry.ignoredParticipantIds.has(rawId)) continue;
      const protoNameForId = rawId ? (registry.protoNames.get(rawId) ?? null) : null;
      const claimedByOtherParticipant = Boolean(
        rawDomName &&
        rawId &&
        ([...registry.protoNames.entries()].some(
          ([otherId, otherName]) =>
            otherId !== rawId && otherName.trim().toLowerCase() === rawDomName.trim().toLowerCase(),
        ) ||
          (isRequestedViewportOnly &&
            [...registry.domNames.entries()].some(
              ([otherId, otherName]) =>
                otherId !== rawId && otherName.trim().toLowerCase() === rawDomName.trim().toLowerCase(),
            ))),
      );
      let name: string | null = rawDomName;
      if (isRequestedViewportOnly) {
        if (registry.isIgnoredName(rawDomName)) {
          name = null;
        } else if (
          protoNameForId ||
          registry.domNames.has(rawId) ||
          registry.participants.get(rawId)?.participant_name ||
          claimedByOtherParticipant
        ) {
          name = protoNameForId ?? registry.domNames.get(rawId) ?? registry.participants.get(rawId)?.participant_name ?? null;
        }
      } else if (
        config.provider === 'google_meet' &&
        protoNameForId &&
        rawDomName &&
        protoNameForId !== rawDomName &&
        claimedByOtherParticipant
      ) {
        name = protoNameForId;
      }
      if (rawId && rawId.length <= 200 && name) {
        seenLiveDom.add(rawId);
        if (registry.domNames.size < 256 || registry.domNames.has(rawId)) registry.domNames.set(rawId, name);
        const existing = registry.participants.get(rawId);
        if (existing && existing.participant_name !== name) {
          existing.participant_name = name;
          updated = true;
        }
      } else if (rawId && (isRequestedViewportOnly || registry.domNames.has(rawId) || registry.protoNames.has(rawId))) {
        seenLiveDom.add(rawId);
      } else if (!rawId && name) {
        seenLiveDom.add(`name:${name}`);
      }
      const csis: number[] = [];
      const streamIds: string[] = [];
      const trackIds: string[] = [];
      const shareVideoStreamIds: string[] = [];
      const shareVideoTrackIds: string[] = [];
      for (const node of [el, ...Array.from(el.querySelectorAll('[data-ssrc], [data-csi], [data-csrc], [data-stream-id], [data-msid], [data-track-id], [data-audio-track-id]')).slice(0, 16)]) {
        for (const attr of ['data-ssrc', 'data-csi', 'data-csrc']) {
          const parsed = parseAttrCsi(node.getAttribute(attr));
          if (parsed !== null) csis.push(parsed);
        }
        for (const attr of ['data-stream-id', 'data-msid']) {
          const val = node.getAttribute(attr)?.trim();
          if (val && val.length <= 256) {
            if (isScreencastTile) shareVideoStreamIds.push(val);
            else streamIds.push(val);
          }
        }
        for (const attr of ['data-track-id', 'data-audio-track-id']) {
          const val = node.getAttribute(attr)?.trim();
          if (val && val.length <= 256) {
            if (isScreencastTile && attr === 'data-track-id') shareVideoTrackIds.push(val);
            else trackIds.push(val);
          }
        }
      }
      for (const media of mediaElements) {
        const src = (media as HTMLMediaElement).srcObject;
        if (src instanceof MediaStream) {
          if (src.getTracks().some(
            (t) => Boolean((t as MediaStreamTrack & {__meetVirtualVideo?: boolean}).__meetVirtualVideo),
          )) {
            continue;
          }
          if (media.tagName.toLowerCase() === 'video') {
            if (isScreencastTile) {
              if (src.id) {
                shareVideoStreamIds.push(src.id);
                if (registry.meetSlideVideoStreamIds.size < 256) registry.meetSlideVideoStreamIds.add(src.id);
                registry.cameraVideoStreamIds.delete(src.id);
              }
              for (const vt of src.getVideoTracks()) {
                if (vt.id) {
                  shareVideoTrackIds.push(vt.id);
                  if (registry.meetSlideVideoTrackIds.size < 256) registry.meetSlideVideoTrackIds.add(vt.id);
                  registry.cameraVideoTrackIds.delete(vt.id);
                }
              }
            } else {
              if (src.id && !registry.meetSlideVideoStreamIds.has(src.id) && registry.cameraVideoStreamIds.size < 512) {
                registry.cameraVideoStreamIds.add(src.id);
              }
              for (const vt of src.getVideoTracks()) {
                if (vt.id && !registry.meetSlideVideoTrackIds.has(vt.id) && registry.cameraVideoTrackIds.size < 512) {
                  registry.cameraVideoTrackIds.add(vt.id);
                }
              }
            }
          }
          if (!isScreencastTile) {
            if (src.id) streamIds.push(src.id);
            for (const t of src.getTracks()) if (t.id) trackIds.push(t.id);
          }
          for (const group of registry.sdpCnames.values()) {
            const sharesStream = src.id && group.stream_ids.has(src.id);
            const sharesTrack = src.getTracks().some((t) => group.track_ids.has(t.id));
            if (sharesStream || sharesTrack) {
              if (!isScreencastTile) {
                csis.push(...group.audio_ssrcs);
                streamIds.push(...group.stream_ids);
                trackIds.push(...group.track_ids);
              }
            }
          }
        }
      }
      if (rawId && registry.sdpCnames.has(rawId)) {
        const group = registry.sdpCnames.get(rawId)!;
        csis.push(...group.audio_ssrcs);
        streamIds.push(...group.stream_ids);
        trackIds.push(...group.track_ids);
      }
      const mappedParentId = rawId && isScreencastTile ? (registry.meetScreencastParent.get(rawId) ?? rawId) : rawId;
      if (isScreencastTile && rawId) {
        const existingScreenEntry = registry.participants.get(rawId);
        if (existingScreenEntry) {
          for (const c of existingScreenEntry.audio_csis) {
            if (registry.meetSlideVideoSsrcs.size < 256) registry.meetSlideVideoSsrcs.add(c);
            registry.cameraVideoCsis.delete(c);
            csis.push(c);
          }
          if (mappedParentId !== rawId) {
            registry.participants.delete(rawId);
            registry.totalParticipants = Math.max(0, registry.totalParticipants - 1);
          }
        }
      }
      let resolvedTeamsRosterId = '';
      if (!mappedParentId && name && config.provider === 'teams') {
        const targetLower = name.trim().toLowerCase();
        const rosterMatches = [...registry.participants.values()].filter(
          (p) =>
            !registry.ignoredParticipantIds.has(p.participant_id) &&
            !p.participant_id.startsWith('dom:') &&
            Boolean(p.participant_name) &&
            p.participant_name!.trim().toLowerCase() === targetLower,
        );
        if (rosterMatches.length === 1) {
          resolvedTeamsRosterId = rosterMatches[0].participant_id;
        }
      }
      const effectiveId =
        mappedParentId ||
        resolvedTeamsRosterId ||
        (name &&
        !(config.provider === 'teams' && isScreencastTile) &&
        (streamIds.length || trackIds.length || csis.length || shareVideoStreamIds.length || shareVideoTrackIds.length)
          ? `dom:${streamIds[0] ?? trackIds[0] ?? shareVideoStreamIds[0] ?? shareVideoTrackIds[0] ?? csis[0]}`
          : '');
      if (effectiveId && (csis.length || streamIds.length || trackIds.length || shareVideoStreamIds.length || shareVideoTrackIds.length)) {
        const effectiveParticipantName =
          isScreencastTile && mappedParentId !== rawId
            ? (registry.domNames.get(effectiveId) ?? registry.protoNames.get(effectiveId) ?? registry.participants.get(effectiveId)?.participant_name ?? name ?? null)
            : (name ?? registry.domNames.get(effectiveId) ?? registry.protoNames.get(effectiveId) ?? null);
        if (registry.ingestParticipantRecord({
          participant_id: effectiveId,
          participant_name: effectiveParticipantName,
          ...(isScreencastTile ? {share_video_csis: csis} : {audio_csis: csis}),
          stream_ids: streamIds,
          track_ids: trackIds,
          share_video_stream_ids: shareVideoStreamIds,
          share_video_track_ids: shareVideoTrackIds,
        }, dataIngestCallbacks)) updated = true;
      }
    }
    liveDomCount = seenLiveDom.size;
    if (liveDomCount > 0) everSawDomParticipants = true;
    if (scanDomChatOptOut()) updated = true;
    if (chatState.syncOptOutCrossLinks(rosterLookup)) updated = true;
    return updated;
  }

  function onRemoteDescription(sdp: string) {
    if (registry.ingestRemoteDescription(sdp, scanDomParticipants)) {
      void inspectReceivers();
    }
  }

  function onDataMessage(input: unknown) {
    if (registry.ingestDataMessage(input, dataIngestCallbacks)) {
      void inspectReceivers();
    }
  }

  const observations = new Map<RTCRtpReceiver, EncodedObservation>();
  let observer: Worker | undefined;
  let observerState: 'unsupported' | 'failed' | 'ready' = 'unsupported';
  let nextObservation = 0;
  function detachObservation(receiver: RTCRtpReceiver) {
    const entry = observations.get(receiver);
    // Provider replacement always wins, including during teardown.
    if (entry?.transform && receiver.transform === entry.transform) receiver.transform = null;
    if (entry && observerState === 'ready') observer?.postMessage({type: 'forget', id: entry.id});
    observations.delete(receiver);
  }
  function observe(receiver: RTCRtpReceiver, pc: RTCPeerConnection) {
    if (receiver.track.kind !== 'audio' || observations.has(receiver)) return;
    for (const [old, entry] of observations) {
      if (old.track.readyState === 'ended' || entry.pc.connectionState === 'closed') detachObservation(old);
    }
    if (observations.size >= 64) { state.reason = 'audio_source_limit'; return; }
    const isRealSfuConnection =
      registry.sdpHasApplication ||
      registry.channelStats.has('collections') ||
      (pc.getConfiguration?.().iceServers?.length ?? 0) > 0 ||
      [...(window.meetCaptureReceivers.dataChannels ?? [])].some((dc) => dc.label === 'collections') ||
      /\bm=application\b/.test(pc.remoteDescription?.sdp ?? '') ||
      /\bm=application\b/.test(pc.localDescription?.sdp ?? '');
    const entry: EncodedObservation = {
      id: ++nextObservation, pc,
      evidence: {state: observerState === 'ready' ? 'waiting_frames' : observerState,
        frame_count: 0, last_frame: null},
    };
    observations.set(receiver, entry);
    if (receiver.transform) entry.evidence.state = 'provider_transform';
    else if (encodedReserved.has(pc)) entry.evidence.state = 'provider_reserved';
    else if (observerState === 'ready' && observer) {
      if ((config.provider ?? 'google_meet') === 'google_meet' && !isRealSfuConnection) {
        try {
          entry.transform = new RTCRtpScriptTransform(observer, {id: entry.id});
          receiver.transform = entry.transform;
        } catch { entry.transform = undefined; entry.evidence.state = 'failed'; }
      } else {
        entry.evidence.state = 'unsupported';
      }
    }
  }
  async function initializeObserver() {
    if (typeof RTCRtpScriptTransform !== 'function' || !('transform' in RTCRtpReceiver.prototype)) return;
    const url = URL.createObjectURL(new Blob([encodedObserverSource], {type: 'application/javascript'}));
    try {
      observer = new Worker(toWorkerScriptUrl(url));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { observerState = 'failed'; observer?.terminate(); resolve(); }, 2000);
        observer!.onerror = (event) => {
          event.preventDefault(); observerState = 'failed'; clearTimeout(timer);
          for (const [receiver, entry] of observations) {
            if (entry.transform && receiver.transform === entry.transform) {
              receiver.transform = null; entry.evidence.state = 'failed';
              entry.transform = undefined; entry.requestedAt = undefined;
              state.reason = 'encoded_transform_failed';
            }
          }
          observer?.terminate(); resolve();
        };
        observer!.onmessage = ({data}) => {
          if (data.type === 'ready') {
            if (observerState !== 'failed') observerState = 'ready';
            clearTimeout(timer); resolve(); return;
          }
          for (const [receiver, entry] of observations) {
            if (entry.id !== data.id || receiver.transform !== entry.transform) continue;
            entry.requestedAt = undefined;
            if (data.type === 'snapshot') entry.evidence = data.evidence;
            else if (data.type === 'failed') {
              receiver.transform = null; entry.evidence.state = 'failed';
              entry.transform = undefined;
              state.reason = 'encoded_transform_failed';
            }
          }
        };
      });
    } catch { observerState = 'failed'; }
    finally { URL.revokeObjectURL(url); }
  }
  const initialized = new Promise<void>((resolve) => {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => resolve(), {once: true});
    else resolve();
  }).then(() => Promise.all([capture.initialize(), initializeObserver()]))
    .then(() => { window.meetCaptureReceivers.observe = observe; state.capture_ready = true; })
    .catch(() => { state.reason = 'capture_modules_failed'; })
    .finally(() => { for (const url of modules) URL.revokeObjectURL(url); });

  const keepaliveAudios = new Map<RTCRtpReceiver, {el: HTMLAudioElement; track: MediaStreamTrack}>();
  const receiverStats = new Map<RTCRtpReceiver, InboundAudioStats>();
  let peerStats: MediaState['peer_connections'] = [];
  let statsAt: number | undefined;
  const finite = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  async function refreshMediaStats() {
    for (const receiver of sources.keys()) {
      const report = await receiver.getStats();
      let best: Record<string, unknown> | undefined;
      let codec: string | null = null;
      report.forEach((stat: Record<string, unknown>) => {
        if (stat.type === 'inbound-rtp' && stat.kind === 'audio' &&
            finite(stat.packetsReceived) >= finite(best?.packetsReceived)) best = stat;
      });
      if (best && typeof best.codecId === 'string') {
        const entry = report.get(best.codecId) as Record<string, unknown> | undefined;
        codec = typeof entry?.mimeType === 'string' ? entry.mimeType : null;
      }
      const lastPacket = best?.lastPacketReceivedTimestamp;
      receiverStats.set(receiver, {
        packets_received: finite(best?.packetsReceived),
        bytes_received: finite(best?.bytesReceived),
        packets_lost: Math.max(0, finite(best?.packetsLost)),
        jitter_buffer_emitted_count: finite(best?.jitterBufferEmittedCount),
        total_samples_received: finite(best?.totalSamplesReceived),
        concealed_samples: finite(best?.concealedSamples),
        silent_concealed_samples: finite(best?.silentConcealedSamples),
        total_audio_energy: finite(best?.totalAudioEnergy),
        audio_level: typeof best?.audioLevel === 'number' ? best.audioLevel : null,
        last_packet_ms_ago: typeof lastPacket === 'number' && typeof best?.timestamp === 'number'
          ? Math.max(0, Math.round(best.timestamp - lastPacket)) : null,
        codec,
      });
    }
    for (const receiver of receiverStats.keys()) if (!sources.has(receiver)) receiverStats.delete(receiver);
    const next: MediaState['peer_connections'] = [];
    const frameConnections = window.meetCaptureReceivers.frameConnections ?? new Set<RTCPeerConnection>();
    for (const [pc, inFrame] of [...[...connections].map((c) => [c, false] as const),
      ...[...frameConnections].map((c) => [c, true] as const)]) {
      if (next.length >= 16) break;
      if (pc.connectionState === 'closed') { if (inFrame) frameConnections.delete(pc); continue; }
      const report = await pc.getStats();
      let dtls: string | null = null, pairId: string | undefined, inboundPackets = 0;
      report.forEach((stat: Record<string, unknown>) => {
        if (stat.type === 'transport') {
          if (typeof stat.dtlsState === 'string') dtls = stat.dtlsState;
          if (typeof stat.selectedCandidatePairId === 'string') pairId = stat.selectedCandidatePairId;
        }
        if (stat.type === 'inbound-rtp' && stat.kind === 'audio') inboundPackets += finite(stat.packetsReceived);
      });
      const pair = pairId ? report.get(pairId) as Record<string, unknown> | undefined : undefined;
      next.push({connection_state: pc.connectionState, ice_connection_state: pc.iceConnectionState,
        dtls_state: dtls, selected_pair_state: typeof pair?.state === 'string' ? pair.state : null,
        selected_pair_bytes_received: pair ? finite(pair.bytesReceived) : null, in_frame: inFrame,
        audio_receivers: pc.getReceivers().filter((r) => r.track?.kind === 'audio').length,
        inbound_audio_packets: inboundPackets});
    }
    peerStats = next;
    statsAt = performance.now();
  }
  let refreshingStats = false;
  const statsInterval = setInterval(() => {
    if (refreshingStats) return;
    refreshingStats = true;
    void refreshMediaStats().catch(() => {}).finally(() => { refreshingStats = false; });
  }, 2000);
  function mediaState(): MediaState {
    const meet = [...document.querySelectorAll<HTMLAudioElement>('audio:not([data-meet-keepalive])')]
      .filter((el) => el.srcObject instanceof MediaStream);
    const keepalive = [...keepaliveAudios.values()].map((entry) => entry.el);
    const capturedTracks = new Set<string>();
    for (const pc of connections) {
      for (const receiver of pc.getReceivers()) if (receiver.track) capturedTracks.add(receiver.track.id);
    }
    const foreign = new Set<string>();
    for (const el of meet) {
      for (const track of (el.srcObject as MediaStream).getAudioTracks()) {
        if (track.readyState === 'live' && !capturedTracks.has(track.id)) foreign.add(track.id);
      }
    }
    return {
      peer_connections: peerStats,
      audio_elements: {meet_total: meet.length, meet_playing: meet.filter((el) => !el.paused).length,
        meet_muted: meet.filter((el) => el.muted).length, meet_foreign_tracks: foreign.size,
        keepalive_total: keepalive.length, keepalive_playing: keepalive.filter((el) => !el.paused).length},
      frames: window.frames.length,
      stats_age_ms: statsAt === undefined ? null : Math.round(performance.now() - statsAt),
    };
  }

  let nextSource = 0;
  let pendingBytes = 0, pendingMessages = 0;
  let bridge: Promise<void> = Promise.resolve();
  let bridgeFailed = false;
  let inspecting: Promise<void> | undefined;
  let inspectAgain = false;
  let stopping: Promise<boolean> | undefined;
  let lastUnboundInspectAt = -Infinity;

  function send(message: MeetBridgeMessage, bytes: number) {
    if (bridgeFailed) return;
    if (pendingMessages >= 256 || pendingBytes + bytes > 12 * 1024 * 1024) {
      bridgeFailed = true; state.reason = 'browser_bridge_limit'; return;
    }
    pendingMessages++; pendingBytes += bytes;
    bridge = bridge.then(async () => {
      if (bridgeFailed) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([window.meetCaptureBridge(message), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Bridge deadline')), 5000);
        })]);
      } catch { bridgeFailed = true; state.reason = 'browser_bridge_failed'; }
      finally { clearTimeout(timer); }
    }).finally(() => { pendingBytes -= bytes; pendingMessages--; });
  }
  const control = (metadata: Record<string, unknown>) => {
    send({attempt_id: config.attempt_id, type: 'control', metadata}, JSON.stringify(metadata).length);
  };
  const sink: CaptureSink = {begin: control, bind: control, end: control, gap: control,
    isOptedOut: (b: Binding) =>
      isParticipantOptedOut(b.participant_id ?? b.speaker_id, b.participant_name),
    chunk: (metadata: Chunk, pcm: Uint8Array) => {
      // Five-second blocks, not one RPC per AudioWorklet render quantum.
      const optedOut = isParticipantOptedOut(metadata.participant_id ?? metadata.speaker_id, metadata.participant_name);
      const silenceChunk = optedOut || chatState.paused;
      const effectivePcm = silenceChunk ? new Uint8Array(pcm.length) : pcm;
      let raw = '';
      for (let offset = 0; offset < effectivePcm.length; offset += 8192) {
        raw += String.fromCharCode(...effectivePcm.subarray(offset, offset + 8192));
      }
      const encoded = btoa(raw);
      send({attempt_id: config.attempt_id, type: 'chunk', metadata, pcm: encoded}, encoded.length + 8192);
      state.audio_samples += metadata.sample_count;
      let chunkActive = false;
      if (!silenceChunk) {
        const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        const totalSamples = Math.floor(pcm.byteLength / 2);
        const frameSamples = 320; // 20ms at 16 kHz — avoid counting a full 5s chunk for one brief click
        let activeSamplesInChunk = 0;
        for (let start = 0; start < totalSamples; start += frameSamples) {
          const end = Math.min(totalSamples, start + frameSamples);
          let frameActive = false;
          for (let s = start; s < end; s += 1) {
            if (Math.abs(view.getInt16(s * 2, true)) >= 200) {
              frameActive = true;
              break;
            }
          }
          if (frameActive) {
            activeSamplesInChunk += end - start;
          }
        }
        if (activeSamplesInChunk > 0) {
          state.active_audio_samples += activeSamplesInChunk;
          chunkActive = true;
        }
      }
      for (const source of sources.values()) {
        if (source.id === metadata.provider_source_id) {
          source.silentSamples = chunkActive || silenceChunk ? 0 : (source.silentSamples ?? 0) + metadata.sample_count;
          break;
        }
      }
    },
    activity: ({level, provider_source_id, participant_id, participant_name, speaker_id}) => {
      if (provider_source_id && level >= 0.025) {
        const nowPerf = performance.now();
        sourceLastVoicedAt.set(provider_source_id, nowPerf);
        if (config.provider === 'webex' && updateWebexActiveSpeakerBindings()) {
          void inspectReceivers();
        } else if (!participant_id && !speaker_id && nowPerf - lastUnboundInspectAt >= 80) {
          lastUnboundInspectAt = nowPerf;
          void inspectReceivers();
        }
      }
      if (chatState.paused) {
        return;
      }
      if (isParticipantOptedOut(participant_id ?? speaker_id, participant_name)) {
        if (level >= 0.02) {
          window.meetVideoTile?.reportOptOutActivity?.(level);
        }
        return;
      }
      window.meetVideoTile?.reportAudioActivity?.(level, participant_name ?? null);
    },
    error: (reason) => { state.reason = reason; }};

  function resolveReceiver(receiver: RTCRtpReceiver): ResolvedAudioBinding {
    const {binding, clearPrevious} = registry.resolveAudioReceiver({
      trackId: receiver.track.id,
      streamIds: receiverStreams?.get(receiver) ?? [],
      rawCsrcs: receiver.getContributingSources(),
      rawSsrcs: receiver.getSynchronizationSources(),
      lastFrame: observations.get(receiver)?.evidence.last_frame ?? null,
      hookedMeta: encodedFrameMeta?.get(receiver) ?? null,
      previous: lastResolvedBindings.get(receiver) ?? null,
    });
    if (clearPrevious) {
      lastResolvedBindings.delete(receiver);
    } else if (binding.bound && binding.signaled_participant_id) {
      lastResolvedBindings.set(receiver, binding);
    }
    return binding;
  }

  async function inspectReceivers() {
    if (stopping) return;
    inspectAgain = true;
    await (inspecting ??= (async () => {
      await initialized;
      if (state.reason) return;
      while (inspectAgain && !stopping) {
        inspectAgain = false;
        scanDomParticipants();
        const live = new Set<RTCRtpReceiver>();
        for (const pc of connections) {
          if (pc.connectionState === 'closed') { connections.delete(pc); continue; }
          const recvTransceivers = new Set<RTCRtpReceiver>();
          if (typeof pc.getTransceivers === 'function') {
            for (const tr of pc.getTransceivers()) {
              if (tr.receiver && (tr.currentDirection === 'recvonly' || tr.currentDirection === 'sendrecv')) {
                recvTransceivers.add(tr.receiver);
              }
            }
          }
          for (const receiver of pc.getReceivers()) {
            if ((received.has(receiver) || recvTransceivers.has(receiver)) &&
                receiver.track?.kind === 'audio' && receiver.track.readyState === 'live') {
              if (!unmuteHookedTracks.has(receiver.track)) {
                unmuteHookedTracks.add(receiver.track);
                receiver.track.addEventListener('unmute', () => { void inspectReceivers(); });
              }
              const receiverActive =
                !receiver.track.muted ||
                receiver.getSynchronizationSources().length > 0 ||
                receiver.getContributingSources().length > 0 ||
                Boolean(receiver.transform) ||
                encodedReserved.has(pc) ||
                observations.has(receiver);
              if (receiverActive) observe(receiver, pc);
              live.add(receiver);
            }
          }
        }
        if (live.size > 64) { state.reason = 'audio_source_limit'; return; }
        const domAudioTracks = new Set<MediaStreamTrack>();
        for (const el of document.querySelectorAll<HTMLAudioElement>('audio:not([data-meet-keepalive])')) {
          const stream = el.srcObject instanceof MediaStream ? el.srcObject : null;
          if (!stream) continue;
          const tracks = stream.getAudioTracks().filter((t) => t.readyState === 'live');
          if (!tracks.length) continue;
          for (const t of tracks) domAudioTracks.add(t);
          if (el.muted) el.muted = false;
          if (el.volume < 1) el.volume = 1;
          if (el.paused) void el.play().catch(() => {});
        }
        for (const [receiver, ka] of keepaliveAudios) {
          if (!live.has(receiver) || ka.track !== receiver.track || domAudioTracks.has(receiver.track)) {
            ka.el.pause();
            ka.el.srcObject = null;
            ka.el.remove();
            keepaliveAudios.delete(receiver);
          } else if (ka.el.paused) {
            void ka.el.play().catch(() => {});
          }
        }
        for (const receiver of live) {
          if (!domAudioTracks.has(receiver.track) && !keepaliveAudios.has(receiver)) {
            try {
              const el = document.createElement('audio');
              el.dataset.meetKeepalive = '1';
              el.autoplay = true;
              el.muted = false;
              el.volume = 1;
              el.style.display = 'none';
              el.srcObject = receiverMediaStreams?.get(receiver) ?? new MediaStream([receiver.track]);
              document.body?.append(el);
              void el.play().catch(() => {});
              keepaliveAudios.set(receiver, {el, track: receiver.track});
            } catch { /* ignore headless audio element errors */ }
          }
        }
        const hasSignaledOrDomParticipants = registry.participants.size > 0 || liveDomCount > 0;
        const silentCaptureWithParticipants =
          hasSignaledOrDomParticipants &&
          state.active_audio_samples === 0 &&
          state.audio_samples >= 16000 * 10;
        for (const [receiver, entry] of observations) {
          if (!live.has(receiver)) { detachObservation(receiver); continue; }
          if (!entry.transform) continue;
          if (receiver.transform !== entry.transform) {
            if (entry.evidence.state !== 'replaced') observer?.postMessage({type: 'forget', id: entry.id});
            entry.evidence.state = 'replaced'; continue;
          }
          if (entry.evidence.state === 'waiting_frames' && entry.evidence.frame_count === 0) {
            entry.waitingSince ??= performance.now();
          } else {
            entry.waitingSince = undefined;
          }
          const stalledWaitingFrames =
            entry.waitingSince !== undefined && performance.now() - entry.waitingSince >= 1000;
          if ((silentCaptureWithParticipants || stalledWaitingFrames) &&
              entry.evidence.state === 'waiting_frames' && entry.evidence.frame_count === 0) {
            receiver.transform = null; entry.transform = undefined; entry.waitingSince = undefined;
            entry.evidence.state = 'unsupported';
            observer?.postMessage({type: 'forget', id: entry.id});
            continue;
          }
          if (entry.requestedAt !== undefined && performance.now() - entry.requestedAt > 5000) {
            observerState = 'failed';
            state.reason = 'encoded_transform_failed';
            for (const [otherReceiver, otherEntry] of observations) {
              if (otherEntry.transform && otherReceiver.transform === otherEntry.transform) {
                otherReceiver.transform = null;
                otherEntry.transform = undefined;
                otherEntry.requestedAt = undefined;
                otherEntry.evidence.state = 'failed';
              }
            }
            observer?.terminate();
            break;
          }
          if (entry.requestedAt === undefined && observerState === 'ready') {
            entry.requestedAt = performance.now(); observer?.postMessage({type: 'snapshot', id: entry.id});
          }
        }
        if (config.provider === 'webex') {
          updateWebexActiveSpeakerBindings();
        }
        for (const [receiver, source] of sources) {
          const rtpStat = receiverStats.get(receiver);
          const rtpHasDecodedEnergy =
            (rtpStat?.jitter_buffer_emitted_count ?? 0) >= 48000 &&
            (rtpStat?.total_audio_energy ?? 0) > 0.001;
          const forceReattach =
            hasSignaledOrDomParticipants &&
            state.active_audio_samples === 0 &&
            !sourceLastVoicedAt.has(source.id) &&
            rtpHasDecodedEnergy &&
            (source.silentSamples ?? 0) >= 16000 * 10 &&
            !source.recovered &&
            source.track === receiver.track;
          if (!live.has(receiver) || receiver.track !== source.track || forceReattach) {
            if (source.track && ![...sources].some(([other, entry]) => other !== receiver &&
                live.has(other) && entry.track === source.track)) await capture.detach(source.track);
            if (!live.has(receiver)) sources.delete(receiver);
            else {
              if (forceReattach) {
                source.recovered = true;
                source.silentSamples = 0;
              }
              source.track = undefined;
            }
          }
        }
        for (const receiver of live) {
          let source = sources.get(receiver);
          if (!source) {
            const obs = observations.get(receiver);
            const hasRtp = !receiver.track.muted ||
              receiver.getSynchronizationSources().length > 0 ||
              receiver.getContributingSources().length > 0 ||
              (obs?.evidence.frame_count ?? 0) > 0 ||
              Boolean(encodedFrameMeta?.get(receiver));
            if (!hasRtp) continue;
            source = {id: `${config.provider ?? 'google_meet'}:${config.meeting_id}:receiver:${++nextSource}`};
            sources.set(receiver, source);
          }
          if (stopping) continue;
          const match = resolveReceiver(receiver);
          const binding: Binding = match.bound && match.signaled_participant_id ? {
            provider_source_id: source.id,
            source_kind: match.source_kind,
            speaker_id: match.source_kind === 'speaker' ? match.signaled_participant_id : null,
            attribution_unknown: false,
            participant_id: match.signaled_participant_id,
            ...(match.participant_name ? {participant_name: match.participant_name} : {}),
          } : {
            provider_source_id: source.id,
            source_kind: 'speaker',
            speaker_id: null,
            attribution_unknown: true,
          };
          if (source.track !== receiver.track) {
            source.track = receiver.track;
            await capture.attach(receiver.track, config.meeting_id, config.attempt_id, binding, sink);
          } else {
            await capture.rebind(receiver.track, binding);
          }
        }
        state.streams = new Set([...sources.values()].map((source) => source.track)).size;
      }
    })().catch(() => { state.reason ||= 'capture_initialization_failed'; })
      .finally(() => { inspecting = undefined; }));
  }

  let nextVideoSource = 0;
  const videoSourceIds = new WeakMap<RTCRtpReceiver, string>();
  let probeVideo: {el: HTMLVideoElement; track: MediaStreamTrack} | null = null;

  function teardownProbeVideo() {
    if (!probeVideo) return;
    try {
      probeVideo.el.pause();
      probeVideo.el.srcObject = null;
      probeVideo.el.remove();
    } catch { /* ignore DOM detach errors */ }
    probeVideo = null;
  }

  function isOutboundOrSelfVideoTrack(
    track: MediaStreamTrack | null | undefined,
    owningPc?: RTCPeerConnection,
  ): boolean {
    if (!track) return true;
    if ((track as MediaStreamTrack & {__meetVirtualVideo?: boolean}).__meetVirtualVideo) {
      return true;
    }
    if (track.label.includes('meet Live-Protokoll')) {
      return true;
    }
    for (const pc of connections) {
      if (pc.connectionState === 'closed') continue;
      for (const sender of pc.getSenders()) {
        if (!sender.track) continue;
        if (sender.track === track) return true;
        if (owningPc && pc === owningPc && sender.track.id === track.id) return true;
      }
    }
    return false;
  }

  function extractZoomSharePresenterName(): {presenterId: string | null; presenterName: string | null} {
    if (!document.body) return {presenterId: null, presenterName: null};
    const explicit = document.querySelector(
      '.sharing-layout-container [data-presenter-id], [class*="sharee-container"] [data-presenter-id], ' +
      '.sharing-layout-container[data-presenter-id], canvas#sharee-container-canvas[data-presenter-id]',
    );
    if (explicit) {
      const pid = explicit.getAttribute('data-presenter-id')?.trim() || null;
      const pname = explicit.getAttribute('data-presenter-name')?.trim() || null;
      if (pid || pname) return {presenterId: pid, presenterName: pname};
    }
    if (registry.zoomActiveSharePresenterId && !registry.ignoredParticipantIds.has(registry.zoomActiveSharePresenterId)) {
      const signaledName =
        registry.participants.get(registry.zoomActiveSharePresenterId)?.participant_name ??
        registry.protoNames.get(registry.zoomActiveSharePresenterId) ??
        registry.domNames.get(registry.zoomActiveSharePresenterId) ??
        null;
      return {presenterId: registry.zoomActiveSharePresenterId, presenterName: signaledName};
    }
    return extractZoomShareBannerPresenter(document) ?? {presenterId: null, presenterName: null};
  }

  function resolveWebRtcShareReceiver(): ShareResolution<RTCRtpReceiver> {
    const candidates: ShareVideoCandidate<RTCRtpReceiver>[] = [];
    for (const pc of connections) {
      if (pc.connectionState === 'closed') continue;
      const midByReceiver = new Map<RTCRtpReceiver, string | null>();
      if (typeof pc.getTransceivers === 'function') {
        for (const tr of pc.getTransceivers()) {
          if (
            tr.receiver &&
            (tr.currentDirection === 'recvonly' ||
              tr.currentDirection === 'sendrecv' ||
              tr.direction === 'recvonly' ||
              tr.direction === 'sendrecv')
          ) {
            midByReceiver.set(tr.receiver, tr.mid ?? null);
          }
        }
      }
      for (const receiver of pc.getReceivers()) {
        if (
          (received.has(receiver) || midByReceiver.has(receiver)) &&
          receiver.track?.kind === 'video' &&
          receiver.track.readyState === 'live' &&
          !isOutboundOrSelfVideoTrack(receiver.track, pc)
        ) {
          const hookedMeta = encodedFrameMeta?.get(receiver);
          candidates.push({
            receiver,
            mid: midByReceiver.get(receiver) ?? null,
            trackId: receiver.track.id,
            streamIds: receiverStreams?.get(receiver) ?? [],
            csrcs: [
              ...new Set([
                ...recentRtpSources(receiver.getContributingSources()).filter(validCsi),
                ...(hookedMeta?.csrcs ?? []).filter(validCsi),
              ]),
            ],
            ssrcs: [
              ...new Set([
                ...recentRtpSources(receiver.getSynchronizationSources()).filter(validCsi),
                ...(validCsi(hookedMeta?.ssrc) ? [hookedMeta.ssrc] : []),
              ]),
            ],
          });
        }
      }
    }
    return registry.resolveShareCandidate(candidates, (pid, pname) => isParticipantOptedOut(pid, pname));
  }

  const sampler = new ScreenShareKeyframeSampler(
    (metadata, base64Png, byteLength) => {
      if (chatState.paused) return;
      send(
        {
          attempt_id: config.attempt_id,
          type: 'keyframe',
          metadata: metadata as unknown as Record<string, unknown>,
          png: base64Png,
        },
        base64Png.length + byteLength + 1024,
      );
    },
    {
      nowUtc: () => capture.nowUtc(),
    },
  );

  let samplingTick = false;
  async function sampleKeyframeTick() {
    if (!keyframesEnabled || stopping || sampler.isHalted || samplingTick) return;
    samplingTick = true;
    try {
      await initialized;
      if (stopping || state.reason || sampler.isHalted) return;
      scanDomParticipants();
      if (chatState.paused) {
        teardownProbeVideo();
        state.keyframes.active_share = false;
        await sampler.tick(null);
        return;
      }

      if (config.provider === 'zoom') {
        teardownProbeVideo();
        const excludedCameraSelector =
          '.gallery-video-container, .speaker-active-container, .video-avatar, #sv-active-video, .sharer-client-sharing-canvas-container';
        const isExcludedZoomCanvas = (c: HTMLCanvasElement) =>
          c === window.meetVideoTile?.canvas ||
          c.hasAttribute('data-meet-video-tile') ||
          /(?:-anno|-anno-presenter)$/i.test(c.id) ||
          Boolean(c.closest(excludedCameraSelector));
        const isValidZoomShareVideo = (v: HTMLVideoElement) => {
          if (
            v.hasAttribute('data-meet-keyframe-probe') ||
            v.id === 'sharer-client-sharing-canvas' ||
            v.id === 'sharer-client-sharing-video' ||
            v.id === '__ZOOM_SDK_SHARING_VIDEO__' ||
            v.closest(excludedCameraSelector)
          ) {
            return false;
          }
          if (v.readyState < 2 || v.videoWidth < 2 || v.videoHeight < 2) return false;
          const src = v.srcObject;
          if (src instanceof MediaStream) {
            if (src.getVideoTracks().some((t) => isOutboundOrSelfVideoTrack(t))) return false;
          }
          return true;
        };

        let shareSurface: {element: HTMLVideoElement | HTMLCanvasElement; width: number; height: number; sourceSuffix: string} | null = null;
        if (!registry.zoomSawShareEvent || registry.zoomActiveSharePresenterId !== null) {
          const shareContainers = Array.from(
            document.querySelectorAll(
              '.sharing-layout, .sharing-layout-container, [class*="sharee-container"], video-player-container[class*="sharee"]',
            ),
          ).filter((el) => !el.closest(excludedCameraSelector));

          const shadowVideos: HTMLVideoElement[] = [];
          const shadowCanvases: HTMLCanvasElement[] = [];
          const visitedRoots = new Set<Element | ShadowRoot>();
          const stack: Array<Element | ShadowRoot> = [...shareContainers];
          while (stack.length > 0 && visitedRoots.size < 64) {
            const root = stack.pop()!;
            if (visitedRoots.has(root)) continue;
            visitedRoots.add(root);
            for (const el of Array.from(root.querySelectorAll('video, canvas, video-player-container, video-player'))) {
              if (el.tagName === 'VIDEO') {
                shadowVideos.push(el as HTMLVideoElement);
              } else if (el.tagName === 'CANVAS') {
                shadowCanvases.push(el as HTMLCanvasElement);
              }
              if (el.shadowRoot && !visitedRoots.has(el.shadowRoot)) {
                stack.push(el.shadowRoot);
              }
            }
            if (root instanceof Element && root.shadowRoot && !visitedRoots.has(root.shadowRoot)) {
              stack.push(root.shadowRoot);
            }
          }

          const readyShareVideo = shadowVideos.find(isValidZoomShareVideo);
          if (readyShareVideo) {
            shareSurface = {
              element: readyShareVideo,
              width: readyShareVideo.videoWidth,
              height: readyShareVideo.videoHeight,
              sourceSuffix: 'share_video:1',
            };
          } else {
            const rawCanvases = [
              ...Array.from(
                document.querySelectorAll<HTMLCanvasElement>(
                  'canvas#sharee-container-canvas, .sharing-layout-container canvas, [class*="sharee-container"] canvas',
                ),
              ),
              ...shadowCanvases,
            ];
            const shareCanvas = rawCanvases.find((c) => !isExcludedZoomCanvas(c));
            if (shareCanvas) {
              shareSurface = {
                element: shareCanvas,
                width: shareCanvas.width || shareCanvas.clientWidth,
                height: shareCanvas.height || shareCanvas.clientHeight,
                sourceSuffix: 'share_canvas:1',
              };
            }
          }
        }
        if (!shareSurface) {
          state.keyframes.active_share = false;
          const nonShareCanvas = Array.from(
            document.querySelectorAll<HTMLCanvasElement>(
              '#sv-active-video canvas, .speaker-active-container canvas, .gallery-video-container canvas',
            ),
          ).some((c) => c !== window.meetVideoTile?.canvas && !c.hasAttribute('data-meet-video-tile'));
          if (nonShareCanvas) {
            state.keyframes.dropped_unverified += 1;
          }
          await sampler.tick(null);
          return;
        }
        const {presenterId, presenterName} = extractZoomSharePresenterName();
        const owner = registry.resolveZoomRosterByPresenter(presenterId, presenterName);
        if (!owner) {
          state.keyframes.active_share = false;
          state.keyframes.dropped_unverified += 1;
          await sampler.tick(null);
          return;
        }
        if (isParticipantOptedOut(owner.participant_id, owner.participant_name)) {
          state.keyframes.active_share = false;
          state.keyframes.dropped_opted_out += 1;
          await sampler.tick(null);
          return;
        }
        state.keyframes.capability = 'active';
        state.keyframes.active_share = true;
        await sampler.tick({
          element: shareSurface.element,
          sourceWidth: shareSurface.width,
          sourceHeight: shareSurface.height,
          provider_source_id: `zoom:${config.meeting_id}:${shareSurface.sourceSuffix}`,
          participant_id: owner.participant_id,
          participant_name: owner.participant_name,
        });
        return;
      }

      const resolution = resolveWebRtcShareReceiver();
      if (resolution.kind !== 'admitted') {
        teardownProbeVideo();
        state.keyframes.active_share = false;
        if (resolution.kind === 'opted_out') {
          state.keyframes.dropped_opted_out += 1;
        } else if (resolution.kind === 'unverified') {
          state.keyframes.dropped_unverified += 1;
        }
        await sampler.tick(null);
        return;
      }

      const {receiver, participant_id, participant_name} = resolution;
      let providerSourceId = videoSourceIds.get(receiver);
      if (!providerSourceId) {
        providerSourceId = `${config.provider ?? 'google_meet'}:${config.meeting_id}:video_receiver:${++nextVideoSource}`;
        videoSourceIds.set(receiver, providerSourceId);
      }

      state.keyframes.capability = 'active';
      state.keyframes.active_share = true;

      let readySubscribedVideo: HTMLVideoElement | null = null;
      for (const el of document.querySelectorAll<HTMLVideoElement>('video:not([data-meet-keyframe-probe])')) {
        const src = el.srcObject;
        if (
          src instanceof MediaStream &&
          src.getVideoTracks().some((t) => t === receiver.track || t.id === receiver.track.id)
        ) {
          if (el.paused) void el.play().catch(() => {});
          if (el.readyState >= 2 && el.videoWidth >= 2 && el.videoHeight >= 2) {
            readySubscribedVideo = el;
            break;
          }
        }
      }

      let targetVideo: HTMLVideoElement | null = readySubscribedVideo;
      if (targetVideo) {
        teardownProbeVideo();
      } else {
        if (!probeVideo || probeVideo.track !== receiver.track) {
          teardownProbeVideo();
          try {
            const el = document.createElement('video');
            el.dataset.meetKeyframeProbe = '1';
            el.autoplay = true;
            el.playsInline = true;
            el.muted = true;
            el.style.position = 'fixed';
            el.style.width = '2px';
            el.style.height = '2px';
            el.style.opacity = '0';
            el.style.pointerEvents = 'none';
            el.srcObject = receiverMediaStreams?.get(receiver) ?? new MediaStream([receiver.track]);
            document.body?.append(el);
            void el.play().catch(() => {});
            probeVideo = {el, track: receiver.track};
          } catch { /* ignore headless video element errors */ }
        } else if (probeVideo.el.paused) {
          void probeVideo.el.play().catch(() => {});
        }
        targetVideo = probeVideo?.el ?? null;
      }

      if (targetVideo && targetVideo.readyState >= 2 && targetVideo.videoWidth >= 2 && targetVideo.videoHeight >= 2) {
        await sampler.tick({
          element: targetVideo,
          sourceWidth: targetVideo.videoWidth,
          sourceHeight: targetVideo.videoHeight,
          provider_source_id: providerSourceId,
          participant_id,
          participant_name,
        });
      }
    } finally {
      state.keyframes.evaluated_ticks = sampler.evaluatedTicks;
      state.keyframes.emitted = sampler.emitted;
      samplingTick = false;
    }
  }

  for (const sdp of window.meetCaptureReceivers.remoteDescriptions?.splice(0) ?? []) onRemoteDescription(sdp);
  window.meetCaptureReceivers.onRemoteDescription = onRemoteDescription;
  for (const queued of window.meetCaptureReceivers.dataMessages?.splice(0) ?? []) onDataMessage(queued);
  window.meetCaptureReceivers.onDataMessage = onDataMessage;

  function sampleOptedOutSpeechWindow() {
    const nowPerf = performance.now();
    let optedOutVoiced = false;
    if (!chatState.paused && chatState.optedOutCount > 0) {
      for (const receiver of sources.keys()) {
        if (receiver.track?.kind !== 'audio' || receiver.track.readyState !== 'live' || receiver.track.muted) {
          continue;
        }
        const match = resolveReceiver(receiver);
        if (!isParticipantOptedOut(match.signaled_participant_id, match.participant_name)) {
          continue;
        }
        for (const item of [
          ...receiver.getSynchronizationSources(),
          ...receiver.getContributingSources(),
        ]) {
          if (
            typeof item.timestamp === 'number' &&
            nowPerf - item.timestamp <= 500 &&
            typeof item.audioLevel === 'number' &&
            Number.isFinite(item.audioLevel) &&
            item.audioLevel >= 0.02
          ) {
            optedOutVoiced = true;
            break;
          }
        }
        if (optedOutVoiced) break;
      }
    }
    chatState.sampleOptedOutSpeech(optedOutVoiced, nowPerf, capture.nowUtc());
  }

  const interval = setInterval(() => {
    sampleOptedOutSpeechWindow();
    void inspectReceivers();
  }, 250);
  const keyframeInterval = keyframesEnabled
    ? setInterval(() => {
        void sampleKeyframeTick();
      }, 1000)
    : undefined;
  const evidence = (receiver: RTCRtpReceiver, id: string) => {
    const source = (item: RTCRtpContributingSource) => ({source: item.source,
      timestamp: item.timestamp, rtp_timestamp: item.rtpTimestamp});
    const match = resolveReceiver(receiver);
    const optedOutReceiver = isParticipantOptedOut(
      match.signaled_participant_id,
      match.participant_name,
    );
    const rawStats = receiverStats.get(receiver);
    const safeStats = rawStats
      ? optedOutReceiver
        ? {...rawStats, audio_level: 0}
        : rawStats
      : undefined;
    return {provider_source_id: id, source_kind: match.source_kind,
      capture_path: 'rtc_receiver',
      track_id: receiver.track.id, csi: match.csi, signaled_participant_id: match.signaled_participant_id,
      ...(match.participant_name ? {participant_name: match.participant_name} : {}),
      source_state: receiver.track.readyState,
      encoded_transform: observations.get(receiver)?.evidence,
      ssrc: receiver.getSynchronizationSources().slice(0, 64).map(source),
      csrc: receiver.getContributingSources().slice(0, 64).map(source),
      ...(safeStats ? {rtp_stats: safeStats} : {})};
  };
  window.meetCaptureReceivers.isReceiverOptedOut = (receiver: RTCRtpReceiver): boolean => {
    const match = resolveReceiver(receiver);
    return isParticipantOptedOut(match.signaled_participant_id, match.participant_name);
  };
  window.meetCapture = {
    haltKeyframes: () => {
      sampler.halt();
      teardownProbeVideo();
      state.keyframes.active_share = false;
    },
    syncOptedOut: (items: string[]): boolean => {
      const added = chatState.syncOptedOut(items, rosterLookup);
      if (added) syncVideoTileFromChat();
      return added;
    },
    inspect: () => {
      scanDomParticipants();
      for (const dc of window.meetCaptureReceivers.dataChannels ?? []) {
        registry.getChannelStat(dc.label || 'default', dc.readyState || 'open');
      }
      state.receiver_sources = [...sources].slice(0, 64).map(([receiver, source]) => evidence(receiver, source.id));
      state.participant_sources = registry.inspectParticipantSources(chatState, {
        everSawDomParticipants,
        liveDomCount,
      });
      state.data_channels = registry.inspectDataChannels();
      state.sdp = registry.inspectSdp();
      state.keyframes.evaluated_ticks = sampler.evaluatedTicks;
      state.keyframes.emitted = sampler.emitted;
      // Media evidence stays the pre-stop snapshot: stopping closes receivers.
      if (!stopping) state.media = mediaState();
      return {...state, keyframes: {...state.keyframes}, audio_clock: capture.inspectClock()};
    },
    stop: () => stopping ??= (async () => {
      clearInterval(interval);
      if (keyframeInterval !== undefined) clearInterval(keyframeInterval);
      clearInterval(statsInterval);
      chatState.closeOpenWindows(capture.nowUtc());
      teardownProbeVideo();
      state.keyframes.active_share = false;
      await initialized;
      await inspecting;
      await capture.stop();
      await bridge;
      window.meetCaptureReceivers.observe = undefined;
      window.meetCaptureReceivers.onDataMessage = undefined;
      window.meetCaptureReceivers.transformDataSend = undefined;
      window.meetCaptureReceivers.onRemoteDescription = undefined;
      for (const [receiver, entry] of observations) {
        if (entry.transform && receiver.transform === entry.transform) {
          receiver.transform = null;
          if (entry.evidence.state !== 'failed') entry.evidence.state = 'stopped';
        }
      }
      for (const [, ka] of keepaliveAudios) {
        ka.el.pause();
        ka.el.srcObject = null;
        ka.el.remove();
      }
      keepaliveAudios.clear();
      observer?.terminate();
      state.drained = !bridgeFailed;
      state.stopped = true;
      return state.drained;
    })(),
  };
}
