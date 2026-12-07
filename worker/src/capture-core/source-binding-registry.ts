import {
  type ChatControlState,
  decodeZoomDisplayName,
  extractZoomAudioSsrcFromStreamId,
  isChatOptOutMessage,
  isIgnoredParticipantNameForBot,
  type OptedOutWindowState,
  parseChatPauseCommand,
  type PauseWindowState,
  type RosterIdentityLookup,
  UI_CHROME_TEXT_RE,
  validCsi,
} from './chat-control-state.js';

export type ProviderKind = 'google_meet' | 'webex' | 'teams' | 'zoom';

export type ParticipantEntry = {
  participant_id: string;
  participant_name: string | null;
  audio_csis: Set<number>;
  share_audio_csis: Set<number>;
  share_video_csis: Set<number>;
  share_video_track_ids: Set<string>;
  share_video_stream_ids: Set<string>;
  track_ids: Set<string>;
  stream_ids: Set<string>;
};

export type SdpCnameGroup = {
  audio_ssrcs: Set<number>;
  video_ssrcs: Set<number>;
  stream_ids: Set<string>;
  track_ids: Set<string>;
};

export type DataChannelStatEntry = {
  ready_state: string;
  text_frames: number;
  binary_frames: number;
  json_frames: number;
  json_keys: Set<string>;
  wire_formats: Set<string>;
  protobuf_fields: Set<string>;
};

export type ParticipantSourcesSnapshot = {
  available: boolean;
  total: number;
  truncated: boolean;
  dom_participants?: number;
  opted_out?: string[];
  paused?: boolean;
  pause_windows?: PauseWindowState[];
  opted_out_windows?: OptedOutWindowState[];
  sources: {
    participant_id: string;
    participant_name?: string | null;
    audio_csis: number[];
    share_audio_csis: number[];
  }[];
};

export type DataChannelSnapshot = {
  label: string;
  ready_state: string;
  text_frames: number;
  binary_frames: number;
  json_frames: number;
  json_keys: string[];
  wire_formats: string[];
  protobuf_fields: string[];
};

export type SdpSnapshot = {
  descriptions: number;
  audio_sections: number;
  video_sections: number;
  ssrc_count: number;
  cname_count: number;
  msid_count: number;
};

export type ResolvedAudioBinding = {
  csi: number | null;
  signaled_participant_id: string | null;
  participant_name: string | null;
  source_kind: 'speaker' | 'share_audio';
  bound: boolean;
};

export type AudioReceiverResolveInput = {
  trackId: string;
  streamIds: string[];
  rawCsrcs: RTCRtpContributingSource[];
  rawSsrcs: RTCRtpContributingSource[];
  lastFrame?: Record<string, unknown> | null;
  hookedMeta?: {ssrc: number | null; csrcs: number[]} | null;
  previous?: ResolvedAudioBinding | null;
};

export type ShareVideoCandidate<TReceiver> = {
  receiver: TReceiver;
  mid: string | null;
  trackId: string;
  streamIds: string[];
  csrcs: number[];
  ssrcs: number[];
};

export type ShareResolution<TReceiver> =
  | {kind: 'admitted'; receiver: TReceiver; participant_id: string; participant_name: string | null}
  | {kind: 'opted_out'}
  | {kind: 'unverified'}
  | {kind: 'none'};

export type DataIngestCallbacks = {
  onBeforeScan?: () => void;
  onOptOut?: (senderId: string | null, senderName: string | null) => boolean;
  onPauseCommand?: (paused: boolean, senderId: string | null, senderName: string | null) => boolean;
  onParticipantsUpdated?: () => void;
  isKnownAudioParticipant?: (deviceId: string) => boolean;
  getWebexLiveAudio?: () => {liveSsrcs: number[]; voicedSsrcs: number[]};
  nowPerf?: () => number;
};

// ── RTP source classification ────────────────────────────────────────────────

const MIN_RTP_VOICE_LEVEL = 0.004;
// On pooled SFU receivers (e.g. Microsoft Teams), a quiet secondary CSRC (breath,
// keyboard noise, mic bleed just above MIN_RTP_VOICE_LEVEL) should not break active
// speaker attribution when one speaker clearly dominates the RTP packet (+12 dB / 4x).
// Genuinely competing double-talk at comparable volume stays fail-closed.
const MIN_DOMINANT_VOICE_LEVEL = 0.02;
const DOMINANT_SPEAKER_RATIO = 4.0;

function pickDominantOrAll(candidates: RTCRtpContributingSource[]): number[] {
  const levelBySource = new Map<number, number | null>();
  for (const item of candidates) {
    const level =
      typeof item.audioLevel === 'number' && Number.isFinite(item.audioLevel)
        ? item.audioLevel
        : null;
    const prev = levelBySource.get(item.source);
    if (prev === undefined || (level !== null && (prev === null || level > prev))) {
      levelBySource.set(item.source, level);
    }
  }
  const entries = [...levelBySource.entries()];
  if (entries.length <= 1) return entries.map(([source]) => source);
  if (entries.every(([, level]) => level !== null)) {
    const ranked = (entries as Array<[number, number]>).sort((a, b) => b[1] - a[1]);
    if (
      ranked[0][1] >= MIN_DOMINANT_VOICE_LEVEL &&
      ranked[0][1] >= ranked[1][1] * DOMINANT_SPEAKER_RATIO
    ) {
      return [ranked[0][0]];
    }
  }
  return entries.map(([source]) => source);
}

function rtpTimestampNewer(a: number, b: number): boolean {
  const diff = (a - b) >>> 0;
  return diff > 0 && diff < 0x80000000;
}

export function classifyRecentRtpSources(items: RTCRtpContributingSource[]): {
  sources: number[];
  onlySilent: boolean;
} {
  if (!items.length) return {sources: [], onlySilent: false};
  let maxTs = -Infinity;
  let maxVoicedTs = -Infinity;
  for (const item of items) {
    const ts =
      typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) ? item.timestamp : null;
    if (ts !== null && ts > maxTs) maxTs = ts;
    if (
      typeof item.audioLevel === 'number' &&
      Number.isFinite(item.audioLevel) &&
      item.audioLevel >= MIN_RTP_VOICE_LEVEL
    ) {
      if (ts !== null && ts > maxVoicedTs) maxVoicedTs = ts;
    }
  }
  const withinMs = (item: RTCRtpContributingSource, refTs: number, windowMs: number) =>
    !Number.isFinite(refTs) ||
    typeof item.timestamp !== 'number' ||
    !Number.isFinite(item.timestamp) ||
    refTs - item.timestamp <= windowMs;

  if (Number.isFinite(maxVoicedTs) && (!Number.isFinite(maxTs) || maxTs - maxVoicedTs <= 120)) {
    const freshVoiced = items.filter(
      (item) =>
        typeof item.audioLevel === 'number' &&
        Number.isFinite(item.audioLevel) &&
        item.audioLevel >= MIN_RTP_VOICE_LEVEL &&
        withinMs(item, maxVoicedTs, 60),
    );
    if (freshVoiced.length > 0) {
      const withRtpTs = freshVoiced.filter(
        (item) =>
          typeof item.rtpTimestamp === 'number' &&
          Number.isFinite(item.rtpTimestamp) &&
          item.rtpTimestamp > 0,
      );
      if (withRtpTs.length === freshVoiced.length) {
        let latestRtpTs = withRtpTs[0].rtpTimestamp;
        for (let i = 1; i < withRtpTs.length; i += 1) {
          if (rtpTimestampNewer(withRtpTs[i].rtpTimestamp, latestRtpTs)) {
            latestRtpTs = withRtpTs[i].rtpTimestamp;
          }
        }
        return {
          sources: pickDominantOrAll(withRtpTs.filter((item) => item.rtpTimestamp === latestRtpTs)),
          onlySilent: false,
        };
      }
      const simultaneous = freshVoiced.filter((item) => withinMs(item, maxVoicedTs, 15));
      if (simultaneous.length > 0) {
        return {sources: pickDominantOrAll(simultaneous), onlySilent: false};
      }
      return {sources: pickDominantOrAll(freshVoiced), onlySilent: false};
    }
  }

  const recent = items.filter((item) => withinMs(item, maxTs, 25));
  if (!recent.length) return {sources: [], onlySilent: false};

  const unmeasuredOrVoiced = recent.filter(
    (item) =>
      typeof item.audioLevel !== 'number' ||
      !Number.isFinite(item.audioLevel) ||
      item.audioLevel >= MIN_RTP_VOICE_LEVEL,
  );
  if (unmeasuredOrVoiced.length > 0) {
    return {sources: unmeasuredOrVoiced.map((item) => item.source), onlySilent: false};
  }
  return {sources: recent.map((item) => item.source), onlySilent: true};
}

export function recentRtpSources(items: RTCRtpContributingSource[]): number[] {
  return classifyRecentRtpSources(items).sources;
}

// ── Wire / Protobuf / SDP parsers ────────────────────────────────────────────

function isProtobufSubmessage(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 2) return false;
  let offset = 0;
  let tags = 0;
  let hasControlByte = false;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      hasControlByte = true;
      break;
    }
  }
  const readVarint = (): number | null => {
    let result = 0;
    let shift = 0;
    while (offset < bytes.byteLength && shift < 64) {
      const b = bytes[offset++];
      result += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return result;
      shift += 7;
    }
    return null;
  };
  while (offset < bytes.byteLength && tags < 512) {
    const tag = readVarint();
    if (tag === null || tag <= 0) return false;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (fieldNo < 1 || fieldNo > 16384) return false;
    tags++;
    if (wireType === 0) {
      if (readVarint() === null) return false;
    } else if (wireType === 1) {
      if (offset + 8 > bytes.byteLength) return false;
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > bytes.byteLength) return false;
      offset += 4;
    } else if (wireType === 2) {
      const len = readVarint();
      if (len === null || len < 0 || offset + len > bytes.byteLength) return false;
      offset += len;
    } else {
      return false;
    }
  }
  if (offset !== bytes.byteLength || tags === 0) return false;
  if (hasControlByte) return true;
  if (tags >= 2) {
    if (bytes[0] < 0x20) return true;
    const text = new TextDecoder('utf-8', {fatal: false}).decode(bytes);
    if (/(?:spaces\/[^/\s]+\/)?devices\/[^/\s]+/.test(text)) return true;
  }
  return false;
}

type ProtobufScanResult = {
  ints: number[];
  strings: string[];
  fields: string[];
  submessages: Uint8Array[];
  jsonMatched: boolean;
};

function unwrapJsonPayloadText(text: string): string | null {
  let trimmed = text.replace(/^\)\]\}'\s*/, '').replace(/^\d+:+/, '').trim();
  if (trimmed.startsWith('POST ') || trimmed.startsWith('HTTP/')) {
    const bodyIdx = trimmed.indexOf('\r\n\r\n');
    if (bodyIdx !== -1) trimmed = trimmed.slice(bodyIdx + 4).trim();
  }
  if (!trimmed || trimmed.length > 262144 || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return null;
  }
  return trimmed;
}

function scanProtobufFields(
  bytes: Uint8Array,
  depth: number,
  tryJson: (text: string) => boolean,
): ProtobufScanResult {
  const ints: number[] = [];
  const strings: string[] = [];
  const fields: string[] = [];
  const submessages: Uint8Array[] = [];
  let jsonMatched = false;

  if (depth > 8 || bytes.byteLength < 2 || bytes.byteLength > 262144) {
    return {ints, strings, fields, submessages, jsonMatched};
  }

  let offset = 0;
  let tags = 0;
  const readVarint = (): number | null => {
    let result = 0;
    let shift = 0;
    while (offset < bytes.byteLength && shift < 64) {
      const b = bytes[offset++];
      result += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return result;
      shift += 7;
    }
    return null;
  };

  while (offset < bytes.byteLength && tags < 512) {
    const tag = readVarint();
    if (tag === null || tag <= 0) break;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (fieldNo < 1 || fieldNo > 536870911) break;
    tags++;
    if (depth === 0 && fields.length < 32) {
      fields.push(`${fieldNo}:${wireType}`);
    }
    if (wireType === 0) {
      const val = readVarint();
      if (val === null) break;
      if (validCsi(val) && val >= 100 && ints.length < 32) ints.push(val);
    } else if (wireType === 1) {
      if (offset + 8 > bytes.byteLength) break;
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > bytes.byteLength) break;
      const val = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
      offset += 4;
      if (validCsi(val) && val > 0 && ints.length < 32) ints.push(val);
    } else if (wireType === 2) {
      const len = readVarint();
      if (len === null || len < 0 || offset + len > bytes.byteLength) break;
      const slice = bytes.subarray(offset, offset + len);
      offset += len;
      if (len > 0 && len <= 65536 && (slice[0] === 0x7b || slice[0] === 0x5b)) {
        const decoded = new TextDecoder('utf-8', {fatal: false}).decode(slice);
        if (tryJson(decoded)) {
          jsonMatched = true;
          continue;
        }
      }
      if (depth < 8 && len >= 2 && isProtobufSubmessage(slice)) {
        submessages.push(slice);
        continue;
      }
      if (len > 0 && len <= 200) {
        const decoded = new TextDecoder('utf-8', {fatal: false}).decode(slice);
        if (!decoded.includes('\ufffd') && /^[\x20-\x7e\u00a0-\ufffc]+$/.test(decoded)) {
          const trimmed = decoded.trim();
          if (/^\d{3,10}$/.test(trimmed)) {
            const num = Number(trimmed);
            if (validCsi(num) && num >= 100 && ints.length < 32) ints.push(num);
          } else if (trimmed) {
            strings.push(trimmed);
          }
        }
      } else if (depth < 8 && len > 200) {
        submessages.push(slice);
      }
    } else {
      break;
    }
  }

  return {ints, strings, fields, submessages, jsonMatched};
}

function isProtobufNameCandidate(
  value: string,
  isDeviceId: (s: string) => boolean,
  excludeA?: string | null,
  excludeB?: string | null,
): boolean {
  return (
    value !== excludeA &&
    value !== excludeB &&
    !isDeviceId(value) &&
    value.length >= 2 &&
    value.length <= 120 &&
    !/^\d+$/.test(value) &&
    !/https?:\/\/|googleusercontent\.com/i.test(value) &&
    !/^(?:spaces\/|devices\/|collections\/|conferenceRecords\/|users\/|FID$)/i.test(value) &&
    !/^(?:audio|video|application|text|image)\/[a-z0-9.+-]+$/i.test(value) &&
    !/^[a-z]{2}(?:-[A-Z]{2})?$/.test(value) &&
    !/^[A-Za-z0-9+/=_-]{20,}$/.test(value)
  );
}

async function decompressPayload(
  bytes: Uint8Array,
  format: 'gzip' | 'deflate',
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== 'function') return null;
  try {
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    void writer.write(new Uint8Array(bytes)).catch(() => {});
    void writer.close().catch(() => {});
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total <= 262144) {
      const {done, value} = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
    if (!total || total > 262144) return null;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

type SdpMsid = {streamId: string; trackId?: string};

type ParsedRemoteSdp = {
  audioSections: number;
  videoSections: number;
  hasApplication: boolean;
  ssrcs: number[];
  cnames: string[];
  msids: string[];
  ssrcCname: Map<number, string>;
  ssrcMsid: Map<number, SdpMsid>;
  cnameEntries: Map<
    string,
    {audioSsrcs: number[]; videoSsrcs: number[]; streamIds: string[]; trackIds: string[]}
  >;
  slideVideoMids: string[];
  slideVideoSsrcs: number[];
  slideVideoStreamIds: string[];
  slideVideoTrackIds: string[];
};

function parseRemoteSdp(sdp: string): ParsedRemoteSdp | null {
  if (typeof sdp !== 'string' || !sdp || sdp.length > 524288) return null;

  let audioSections = 0;
  let videoSections = 0;
  let hasApplication = false;
  let currentMedia: 'audio' | 'video' | 'other' = 'other';

  const ssrcs = new Set<number>();
  const cnames = new Set<string>();
  const msids = new Set<string>();
  const ssrcCname = new Map<number, string>();
  const ssrcMsid = new Map<number, SdpMsid>();
  const cnameEntries = new Map<
    string,
    {audioSsrcs: Set<number>; videoSsrcs: Set<number>; streamIds: Set<string>; trackIds: Set<string>}
  >();
  const slideVideoMids = new Set<string>();
  const slideVideoSsrcs = new Set<number>();
  const slideVideoStreamIds = new Set<string>();
  const slideVideoTrackIds = new Set<string>();

  let sectionMsid: SdpMsid | null = null;
  let sectionMid: string | null = null;
  let sectionIsSlides = false;
  let sectionSsrcs: number[] = [];

  const flushVideoSection = () => {
    if (currentMedia !== 'video' || !sectionIsSlides) return;
    if (sectionMid && slideVideoMids.size < 128) slideVideoMids.add(sectionMid);
    if (sectionMsid) {
      if (slideVideoStreamIds.size < 256) slideVideoStreamIds.add(sectionMsid.streamId);
      if (sectionMsid.trackId && slideVideoTrackIds.size < 256) {
        slideVideoTrackIds.add(sectionMsid.trackId);
      }
    }
    for (const ssrc of sectionSsrcs) {
      if (slideVideoSsrcs.size < 256) slideVideoSsrcs.add(ssrc);
    }
  };

  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('m=audio ')) {
      flushVideoSection();
      currentMedia = 'audio';
      audioSections++;
      sectionMsid = null;
      sectionMid = null;
      sectionIsSlides = false;
      sectionSsrcs = [];
    } else if (line.startsWith('m=video ')) {
      flushVideoSection();
      currentMedia = 'video';
      videoSections++;
      sectionMsid = null;
      sectionMid = null;
      sectionIsSlides = false;
      sectionSsrcs = [];
    } else if (line.startsWith('m=')) {
      flushVideoSection();
      if (line.startsWith('m=application ')) hasApplication = true;
      currentMedia = 'other';
      sectionMsid = null;
      sectionMid = null;
      sectionIsSlides = false;
      sectionSsrcs = [];
    } else if (line.startsWith('a=mid:')) {
      const mid = line.slice(6).trim();
      if (mid && mid.length <= 64) sectionMid = mid;
    } else if (
      currentMedia === 'video' &&
      (line === 'a=content:slides' ||
        /^a=content:.*\bslides\b/i.test(line) ||
        /^a=label:.*(?:screen|slides|presentation)/i.test(line))
    ) {
      sectionIsSlides = true;
    } else if (line.startsWith('a=msid:')) {
      const parts = line.slice(7).trim().split(/\s+/);
      if (parts[0] && parts[0] !== '-' && parts[0].length <= 256) {
        sectionMsid = {streamId: parts[0], trackId: parts[1]};
        if (msids.size < 256) msids.add(parts[0]);
      }
    } else if (line.startsWith('a=ssrc:')) {
      const match = /^a=ssrc:(\d+)\s+([a-zA-Z0-9_-]+):(.*)$/.exec(line);
      if (!match) continue;
      const ssrc = Number(match[1]);
      const attr = match[2].toLowerCase();
      const val = match[3].trim();
      if (!validCsi(ssrc)) continue;
      if (ssrcs.size < 256) ssrcs.add(ssrc);
      if (currentMedia === 'video' && sectionSsrcs.length < 64 && !sectionSsrcs.includes(ssrc)) {
        sectionSsrcs.push(ssrc);
      }
      if (attr === 'cname' && val && val.length <= 256) {
        if (cnames.size < 256) cnames.add(val);
        ssrcCname.set(ssrc, val);
        let group = cnameEntries.get(val);
        if (!group && cnameEntries.size < 256) {
          group = {
            audioSsrcs: new Set(),
            videoSsrcs: new Set(),
            streamIds: new Set(),
            trackIds: new Set(),
          };
          cnameEntries.set(val, group);
        }
        if (group) {
          if (currentMedia === 'audio' && group.audioSsrcs.size < 64) group.audioSsrcs.add(ssrc);
          if (currentMedia === 'video' && group.videoSsrcs.size < 64) group.videoSsrcs.add(ssrc);
          if (sectionMsid && currentMedia === 'audio') {
            if (group.streamIds.size < 64) group.streamIds.add(sectionMsid.streamId);
            if (sectionMsid.trackId && group.trackIds.size < 64) {
              group.trackIds.add(sectionMsid.trackId);
            }
          }
        }
      } else if (attr === 'msid' && val) {
        const parts = val.split(/\s+/);
        if (parts[0] && parts[0] !== '-' && parts[0].length <= 256) {
          ssrcMsid.set(ssrc, {streamId: parts[0], trackId: parts[1]});
          if (msids.size < 256) msids.add(parts[0]);
        }
      }
    }
  }
  flushVideoSection();

  const normalizedCnames = new Map<
    string,
    {audioSsrcs: number[]; videoSsrcs: number[]; streamIds: string[]; trackIds: string[]}
  >();
  for (const [cname, group] of cnameEntries) {
    normalizedCnames.set(cname, {
      audioSsrcs: [...group.audioSsrcs],
      videoSsrcs: [...group.videoSsrcs],
      streamIds: [...group.streamIds],
      trackIds: [...group.trackIds],
    });
  }

  return {
    audioSections,
    videoSections,
    hasApplication,
    ssrcs: [...ssrcs],
    cnames: [...cnames],
    msids: [...msids],
    ssrcCname,
    ssrcMsid,
    cnameEntries: normalizedCnames,
    slideVideoMids: [...slideVideoMids],
    slideVideoSsrcs: [...slideVideoSsrcs],
    slideVideoStreamIds: [...slideVideoStreamIds],
    slideVideoTrackIds: [...slideVideoTrackIds],
  };
}

// ── DOM extraction helpers (pure functions over passed DOM elements) ─────────

const MEET_PRESENTATION_SUFFIX_RE =
  /\s*(?:\((?:Presentation|Präsentation)\)|['’]s\s+presentation|\s+is\s+presenting|\s+präsentiert)\s*$/i;

const TILE_OWNER_SELECTOR =
  '[data-participant-id], [data-requested-participant-id], [data-member-id], ' +
  '[data-endpoint-id], [data-user-id], .participants-li[data-participants-row]';

const MATERIAL_ICON_RE = /material-icons|google-symbols|google-material-icons/i;

const ICON_LIGATURE_RE =
  /^(devices|mic|mic_off|mic_none|more_vert|keep|keep_off|keep_outline|push_pin|frame_person|visual_effects|volume_up|volume_off|present_to_all|screen_share|stop_screen_share|zoom_in|open_in_new|open_in_full)$/i;

const ZOOM_SHARE_BANNER_PATTERNS = [
  /You are viewing\s+(.+?)(?:['’]s|s)\s+screen/i,
  /Viewing\s+(.+?)(?:['’]s|s)\s+screen/i,
  /Sie sehen den Bildschirm von\s+(.+?)(?:\s*$|[.!|])/i,
  /(.+?)\s+(?:is sharing|shared)\s+(?:their\s+)?screen/i,
  /(.+?)\s+gibt\s+(?:den\s+)?Bildschirm\s+frei/i,
];

export function extractDomParticipantName(el: Element): string | null {
  const cleanCandidate = (raw: string): string | null => {
    const stripped = raw.replace(MEET_PRESENTATION_SUFFIX_RE, '').trim();
    return stripped && stripped.length >= 2 && stripped.length <= 120 && stripped !== 'fixture'
      ? stripped
      : null;
  };
  for (const attr of ['data-participant-name', 'data-self-name', 'data-display-name']) {
    const val = el.getAttribute(attr)?.trim();
    if (val && val.length <= 200 && val !== 'fixture') return cleanCandidate(val) ?? val;
  }
  if (el.getAttribute('data-cid') === 'calling-participant-stream') {
    const tidName = el.getAttribute('data-tid')?.trim();
    if (
      tidName &&
      tidName.length <= 200 &&
      !/^(?:calling-|video-|stage-|roster-|share-)/i.test(tidName)
    ) {
      return cleanCandidate(tidName) ?? tidName;
    }
  }
  if (el.getAttribute('role') === 'listitem') {
    const aria = el.getAttribute('aria-label')?.trim();
    const cleanedAria = aria ? cleanCandidate(aria) : null;
    if (cleanedAria) return cleanedAria;
  }
  if (el.hasAttribute('data-participants-row') || el.classList.contains('participants-li')) {
    const displayNameEl = el.querySelector('.participants-item__display-name');
    const rawDisplay = (
      displayNameEl?.textContent ||
      el.getAttribute('aria-label')?.split(',')[0] ||
      ''
    ).trim();
    const cleaned = rawDisplay
      .replace(/\s*\((?:Host|Co-host|Gastgeber|Co-Gastgeber|Me|Ich)\)\s*$/i, '')
      .trim();
    if (cleaned && cleaned.length >= 2 && cleaned.length <= 120 && cleaned !== 'fixture') {
      return cleaned;
    }
  }
  const belongsToTile = (node: Element): boolean => {
    const owner = node.closest(TILE_OWNER_SELECTOR);
    return !owner || owner === el;
  };
  const subCandidates = el.querySelectorAll(
    '[data-participant-name], [data-self-name], [data-display-name], ' +
      '[data-tid="roster-person-name"], [data-tid="video-tile-name"], ' +
      '.participants-item__display-name, ' +
      '[class*="participant-name"], [class*="participantName"], [class*="displayName"], [class*="nameplate"]',
  );
  for (const sub of Array.from(subCandidates).slice(0, 16)) {
    if (!belongsToTile(sub)) continue;
    const attrVal = (
      sub.getAttribute('data-participant-name') ||
      sub.getAttribute('data-self-name') ||
      sub.getAttribute('data-display-name') ||
      sub.textContent ||
      ''
    ).trim();
    if (attrVal && attrVal.length <= 200 && attrVal !== 'fixture') {
      return cleanCandidate(attrVal) ?? attrVal;
    }
  }
  for (const np of Array.from(el.querySelectorAll('.notranslate, [jsslot]')).slice(0, 16)) {
    if (
      !belongsToTile(np) ||
      np.children.length > 0 ||
      np.closest('button') ||
      np.closest('[role="tooltip"]')
    ) {
      continue;
    }
    const cls = typeof np.className === 'string' ? np.className : '';
    if (MATERIAL_ICON_RE.test(cls)) continue;
    const txt = (np.textContent || '').trim();
    if (
      txt &&
      !UI_CHROME_TEXT_RE.test(txt) &&
      !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(txt) &&
      !ICON_LIGATURE_RE.test(txt)
    ) {
      const cleaned = cleanCandidate(txt);
      if (cleaned) return cleaned;
    }
  }
  for (const child of Array.from(el.querySelectorAll('span, div, p')).slice(0, 64)) {
    if (
      !belongsToTile(child) ||
      child.children.length > 0 ||
      child.closest('button') ||
      child.closest('[role="tooltip"]') ||
      child.closest('[aria-hidden="true"]')
    ) {
      continue;
    }
    const cls = child.className || '';
    if (typeof cls === 'string' && MATERIAL_ICON_RE.test(cls)) continue;
    const txt = (child.textContent || '').trim();
    if (
      txt &&
      txt.length >= 2 &&
      txt.length <= 120 &&
      txt !== 'fixture' &&
      !UI_CHROME_TEXT_RE.test(txt) &&
      !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(txt) &&
      !ICON_LIGATURE_RE.test(txt)
    ) {
      return cleanCandidate(txt) ?? txt;
    }
  }
  return null;
}

export function parseAttrCsi(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw.trim())) return null;
  const num = Number(raw.trim());
  return validCsi(num) ? num : null;
}

export function extractZoomShareBannerPresenter(
  doc: Document,
): {presenterId: string | null; presenterName: string | null} | null {
  const banners = doc.querySelectorAll(
    '.sharee-sharing-indicator__tip, [class*="sharee-sharing-indicator"], ' +
      '[class*="share-info"], [class*="sharing-banner"], [class*="view-sharing"], ' +
      '[aria-label*="screen" i], [aria-label*="Bildschirm" i]',
  );
  for (const banner of Array.from(banners).slice(0, 32)) {
    const candidates = [banner.getAttribute('aria-label') ?? '', banner.textContent ?? ''];
    for (const raw of candidates) {
      const cleaned = raw.trim().replace(/\s+/g, ' ');
      if (!cleaned || cleaned.length > 240) continue;
      for (const pat of ZOOM_SHARE_BANNER_PATTERNS) {
        const m = pat.exec(cleaned);
        if (m?.[1]) {
          const name = m[1]
            .replace(/\s*\((?:Host|Co-host|Gastgeber|Co-Gastgeber|Organizer|Organisator)\)\s*$/i, '')
            .trim();
          if (name && name.length <= 200) {
            return {presenterId: null, presenterName: name};
          }
        }
      }
    }
  }
  return null;
}

// ── Stateful SourceBindingRegistry ───────────────────────────────────────────

/**
 * Stateful in-process registry unifying participant roster, SDP/DataChannel/Protobuf
 * signaling ingestion, fail-closed audio receiver resolution, and camera-vs-share video
 * classification across Google Meet, Microsoft Teams, Cisco Webex, and Zoom.
 */
export class SourceBindingRegistry {
  readonly provider: ProviderKind;
  private readonly botDisplayName: string | null;

  readonly participants = new Map<string, ParticipantEntry>();
  readonly domNames = new Map<string, string>();
  readonly protoNames = new Map<string, string>();
  readonly ignoredParticipantIds = new Set<string>();
  readonly cameraVideoCsis = new Set<number>();
  readonly cameraVideoStreamIds = new Set<string>();
  readonly cameraVideoTrackIds = new Set<string>();
  readonly meetSlideVideoMids = new Set<string>();
  readonly meetSlideVideoSsrcs = new Set<number>();
  readonly meetSlideVideoStreamIds = new Set<string>();
  readonly meetSlideVideoTrackIds = new Set<string>();
  readonly meetScreencastParent = new Map<string, string>();
  readonly sdpCnames = new Map<string, SdpCnameGroup>();
  readonly sdpStats = {
    descriptions: 0,
    audio_sections: 0,
    video_sections: 0,
    ssrcs: new Set<number>(),
    cnames: new Set<string>(),
    msids: new Set<string>(),
  };
  readonly channelStats = new Map<string, DataChannelStatEntry>();

  sdpHasApplication = false;
  totalParticipants = 0;

  webexSelfParticipantId: string | null = null;
  readonly webexSelfCsis = new Set<number>();
  readonly webexParticipantOwnedCsis = new Map<string, Set<number>>();
  readonly webexParticipantDeviceCsis = new Map<string, Set<number>>();
  readonly webexSlotSsrcToCsi = new Map<number, number>();
  readonly webexSsrcToParticipant = new Map<number, string>();
  readonly webexSlideVideoSsrcToParticipant = new Map<number, string>();
  webexCurrentActiveSpeakerCsis: number[] = [];
  webexLastActiveSpeakerAt = 0;

  zoomSelfUserId: string | null = null;
  readonly zoomAudioSsrcToParticipant = new Map<number, string>();
  zoomSawShareEvent = false;
  zoomActiveSharePresenterId: string | null = null;

  private readonly rosterLookup: RosterIdentityLookup;

  constructor(provider: ProviderKind = 'google_meet', botDisplayName?: string | null) {
    this.provider = provider;
    this.botDisplayName = botDisplayName ?? null;
    this.rosterLookup = {
      isSelfOrIgnoredId: (id: string) =>
        id === this.webexSelfParticipantId ||
        id === this.zoomSelfUserId ||
        this.ignoredParticipantIds.has(id),
      lookupName: (id: string) =>
        this.domNames.get(id) ??
        this.protoNames.get(id) ??
        this.participants.get(id)?.participant_name ??
        null,
      iterIdentityPairs: () => this.iterIdentityPairs(),
    };
  }

  asRosterLookup(): RosterIdentityLookup {
    return this.rosterLookup;
  }

  private *iterIdentityPairs(): Iterable<[string, string | null]> {
    for (const p of this.participants.values()) {
      yield [p.participant_id, p.participant_name];
    }
    for (const [pid, name] of this.domNames) {
      yield [pid, name];
    }
    for (const [pid, name] of this.protoNames) {
      yield [pid, name];
    }
  }

  isIgnoredName(name: string | null | undefined): boolean {
    return isIgnoredParticipantNameForBot(name, this.botDisplayName);
  }

  markIgnoredParticipant(id: string): boolean {
    this.ignoredParticipantIds.add(id);
    this.domNames.delete(id);
    this.protoNames.delete(id);
    if (this.participants.delete(id)) {
      this.totalParticipants = Math.max(0, this.totalParticipants - 1);
      return true;
    }
    return false;
  }

  getChannelStat(label: string, readyState = 'open'): DataChannelStatEntry | undefined {
    const clean = (label || 'default').slice(0, 128);
    let stat = this.channelStats.get(clean);
    if (!stat && this.channelStats.size < 32) {
      stat = {
        ready_state: readyState,
        text_frames: 0,
        binary_frames: 0,
        json_frames: 0,
        json_keys: new Set(),
        wire_formats: new Set(),
        protobuf_fields: new Set(),
      };
      this.channelStats.set(clean, stat);
    }
    if (stat) stat.ready_state = readyState;
    return stat;
  }

  syncZoomSdpBindings(): boolean {
    if (this.provider !== 'zoom' || !this.zoomAudioSsrcToParticipant.size) return false;
    let changed = false;
    for (const [cname, group] of this.sdpCnames) {
      let zoomAudioSsrc = extractZoomAudioSsrcFromStreamId(cname);
      if (zoomAudioSsrc === null) {
        for (const sid of group.stream_ids) {
          zoomAudioSsrc = extractZoomAudioSsrcFromStreamId(sid);
          if (zoomAudioSsrc !== null) break;
        }
      }
      if (zoomAudioSsrc === null) continue;
      const pid = this.zoomAudioSsrcToParticipant.get(zoomAudioSsrc);
      if (!pid || pid === this.zoomSelfUserId || this.ignoredParticipantIds.has(pid)) continue;
      if (
        this.ingestParticipantRecord({
          participant_id: pid,
          participant_name:
            this.protoNames.get(pid) ??
            this.domNames.get(pid) ??
            this.participants.get(pid)?.participant_name ??
            null,
          audio_csis: [zoomAudioSsrc, ...group.audio_ssrcs],
          stream_ids: [...group.stream_ids],
          track_ids: [...group.track_ids],
        })
      ) {
        changed = true;
      }
    }
    return changed;
  }

  findWebexParticipantByCsi(csi: number): string | null {
    for (const [pid, set] of this.webexParticipantOwnedCsis) {
      if (set.has(csi)) return pid;
    }
    const masked = (csi & 0xfffffffe) >>> 0;
    for (const [pid, set] of this.webexParticipantOwnedCsis) {
      for (const pCsi of set) {
        if (((pCsi & 0xfffffffe) >>> 0) === masked) return pid;
      }
    }
    for (const [pid, set] of this.webexParticipantDeviceCsis) {
      if (set.has(csi)) return pid;
      for (const pCsi of set) {
        if (((pCsi & 0xfffffffe) >>> 0) === masked) return pid;
      }
    }
    return null;
  }

  ingestWebexSelf(selfNode: Record<string, unknown>): void {
    if (typeof selfNode.id === 'string' && selfNode.id.trim()) {
      this.webexSelfParticipantId = selfNode.id.trim();
      this.participants.delete(this.webexSelfParticipantId);
      this.webexParticipantOwnedCsis.delete(this.webexSelfParticipantId);
      this.webexParticipantDeviceCsis.delete(this.webexSelfParticipantId);
    }
    const status =
      selfNode.status && typeof selfNode.status === 'object'
        ? (selfNode.status as Record<string, unknown>)
        : undefined;
    if (Array.isArray(status?.csis)) {
      for (const c of status.csis) if (validCsi(c)) this.webexSelfCsis.add(c);
    }
    if (Array.isArray(selfNode.devices)) {
      for (const dev of selfNode.devices.slice(0, 16)) {
        if (!dev || typeof dev !== 'object') continue;
        const devRec = dev as Record<string, unknown>;
        if (Array.isArray(devRec.csis)) {
          for (const c of devRec.csis) if (validCsi(c)) this.webexSelfCsis.add(c);
        }
        if (Array.isArray(devRec.mediaSessions)) {
          for (const ms of devRec.mediaSessions.slice(0, 16)) {
            if (ms && typeof ms === 'object' && validCsi((ms as Record<string, unknown>).csi)) {
              this.webexSelfCsis.add((ms as Record<string, unknown>).csi as number);
            }
          }
        }
      }
    }
  }

  updateWebexActiveSpeakerBindings(
    liveSsrcs: number[],
    voicedSsrcs: number[],
    nowPerf: number,
  ): boolean {
    if (this.provider !== 'webex') return false;
    let changed = false;
    for (const [slotSsrc, stCsi] of this.webexSlotSsrcToCsi) {
      const pid = this.findWebexParticipantByCsi(stCsi);
      if (pid && pid !== this.webexSelfParticipantId && this.webexSsrcToParticipant.get(slotSsrc) !== pid) {
        this.webexSsrcToParticipant.set(slotSsrc, pid);
        changed = true;
      }
    }
    for (const [ssrc, pid] of this.webexSsrcToParticipant) {
      if (!this.participants.has(pid) || pid === this.webexSelfParticipantId) {
        this.webexSsrcToParticipant.delete(ssrc);
        changed = true;
      }
    }
    const activePids: string[] = [];
    if (this.webexCurrentActiveSpeakerCsis.length > 0 && nowPerf - this.webexLastActiveSpeakerAt <= 3000) {
      for (const csi of this.webexCurrentActiveSpeakerCsis) {
        const pid = this.findWebexParticipantByCsi(csi);
        if (pid && pid !== this.webexSelfParticipantId && !activePids.includes(pid)) {
          activePids.push(pid);
        }
      }
    }
    if (activePids.length > 0) {
      const shareCsis = new Set<number>();
      for (const p of this.participants.values()) {
        for (const sc of p.share_audio_csis) shareCsis.add(sc);
      }
      const filteredLive = liveSsrcs.filter((s) => !shareCsis.has(s) && !this.webexSlotSsrcToCsi.has(s));
      const liveSet = new Set(filteredLive);
      const filteredVoiced = voicedSsrcs.filter((s) => liveSet.has(s));
      const candidateSsrcs =
        filteredVoiced.length > 0 ? filteredVoiced : filteredLive.length === 1 ? filteredLive : [];
      if (candidateSsrcs.length > 0) {
        const unresolvedSsrcs = candidateSsrcs.filter((s) => {
          const cur = this.webexSsrcToParticipant.get(s);
          return !cur || !activePids.includes(cur);
        });
        const matchedPids = new Set(
          candidateSsrcs
            .map((s) => this.webexSsrcToParticipant.get(s))
            .filter((p): p is string => Boolean(p && activePids.includes(p))),
        );
        const unassignedPids = activePids.filter((p) => !matchedPids.has(p));
        if (unresolvedSsrcs.length === 1 && unassignedPids.length === 1) {
          const targetSsrc = unresolvedSsrcs[0];
          const targetPid = unassignedPids[0];
          if (this.webexSsrcToParticipant.get(targetSsrc) !== targetPid) {
            this.webexSsrcToParticipant.set(targetSsrc, targetPid);
            changed = true;
          }
        }
      }
    }
    for (const [ssrc, ownerId] of this.webexSsrcToParticipant) {
      for (const [pid, entry] of this.participants) {
        if (pid === ownerId) {
          if (entry.audio_csis.size < 64 && !entry.audio_csis.has(ssrc)) {
            entry.audio_csis.add(ssrc);
            changed = true;
          }
        } else if (entry.audio_csis.delete(ssrc)) {
          changed = true;
        }
      }
    }
    return changed;
  }

  ingestParticipantRecord(
    node: Record<string, unknown>,
    callbacks?: Pick<DataIngestCallbacks, 'getWebexLiveAudio' | 'nowPerf'>,
  ): boolean {
    const details =
      node.details && typeof node.details === 'object'
        ? (node.details as Record<string, unknown>)
        : undefined;
    const person =
      node.person && typeof node.person === 'object'
        ? (node.person as Record<string, unknown>)
        : undefined;
    const isWebexParticipant =
      this.provider === 'webex' &&
      Boolean(
        person ||
          Array.isArray(node.devices) ||
          (typeof node.url === 'string' && node.url.includes('/locus/')),
      );
    const isZoomParticipant =
      this.provider === 'zoom' &&
      Boolean(
        node.userId !== undefined ||
          node.user_id !== undefined ||
          node.userName !== undefined ||
          node.user_name !== undefined ||
          node.audioSsrc !== undefined,
      );
    const rawIdCandidate =
      node.participant_id ??
      node.participantId ??
      node.endpointId ??
      details?.id ??
      (isWebexParticipant ? node.id : undefined) ??
      (isZoomParticipant ? (node.userId ?? node.user_id ?? node.id) : undefined);
    const rawId =
      typeof rawIdCandidate === 'number' && Number.isFinite(rawIdCandidate) && isZoomParticipant
        ? String(rawIdCandidate)
        : rawIdCandidate;
    if (typeof rawId !== 'string' || !rawId.trim() || rawId.length > 200) return false;
    const id = rawId.trim();
    if (isWebexParticipant && id === this.webexSelfParticipantId) return false;
    if (this.provider === 'zoom' && id === this.zoomSelfUserId) return false;
    if (this.ignoredParticipantIds.has(id)) return false;
    const rawName =
      this.domNames.get(id) ??
      node.participant_name ??
      node.participantName ??
      node.displayName ??
      node.userName ??
      node.user_name ??
      details?.displayName ??
      person?.name ??
      person?.displayName ??
      person?.primaryDisplayString ??
      this.protoNames.get(id);
    const cleanedName =
      typeof rawName === 'string' && rawName.trim() && rawName.trim().length <= 200
        ? rawName.trim()
        : null;
    if (this.isIgnoredName(cleanedName)) {
      this.markIgnoredParticipant(id);
      return false;
    }
    if (cleanedName && !this.domNames.has(id) && (this.protoNames.size < 256 || this.protoNames.has(id))) {
      this.protoNames.set(id, cleanedName);
    }

    const teamsAudioCsis: number[] = [];
    const teamsShareCsis: number[] = [];
    const teamsShareVideoCsis: number[] = [];
    if (node.endpoints && typeof node.endpoints === 'object') {
      for (const ep of Object.values(node.endpoints as Record<string, unknown>).slice(0, 16)) {
        if (!ep || typeof ep !== 'object') continue;
        const epRec = ep as Record<string, unknown>;
        for (const [modKey, mod] of Object.entries(epRec).slice(0, 12)) {
          if (!mod || typeof mod !== 'object') continue;
          const streams = (mod as Record<string, unknown>).mediaStreams;
          if (!Array.isArray(streams)) continue;
          const isShareModality = /share|sharing|vbss|screen/i.test(modKey);
          for (const ms of streams.slice(0, 16)) {
            if (!ms || typeof ms !== 'object') continue;
            const msRec = ms as Record<string, unknown>;
            const sid =
              typeof msRec.sourceId === 'string' && /^\d+$/.test(msRec.sourceId)
                ? Number(msRec.sourceId)
                : msRec.sourceId;
            if (!validCsi(sid)) continue;
            const msType = typeof msRec.type === 'string' ? msRec.type.toLowerCase() : '';
            const msContent = typeof msRec.content === 'string' ? msRec.content.toLowerCase() : '';
            if (
              msType === 'applicationsharing-audio' ||
              msType === 'sharing-audio' ||
              (isShareModality && msType === 'audio')
            ) {
              teamsShareCsis.push(sid);
            } else if (msType === 'audio') {
              teamsAudioCsis.push(sid);
            } else if (
              msType === 'applicationsharing-video' ||
              msType === 'sharing-video' ||
              msType === 'vbss' ||
              /share|screen|vbss/i.test(msType) ||
              /screen|slide|share/i.test(msContent) ||
              (isShareModality && msType === 'video')
            ) {
              teamsShareVideoCsis.push(sid);
              this.cameraVideoCsis.delete(sid);
            } else if (msType === 'video') {
              if (this.cameraVideoCsis.size < 512) this.cameraVideoCsis.add(sid);
            }
          }
        }
      }
    }

    const webexAudioCsis: number[] = [];
    const webexShareCsis: number[] = [];
    const webexShareVideoCsis: number[] = [];
    const webexDeviceFallbackCsis: number[] = [];
    if (isWebexParticipant) {
      if (node.state === 'LEFT' || node.state === 'REMOVED') {
        this.webexParticipantOwnedCsis.delete(id);
        this.webexParticipantDeviceCsis.delete(id);
        for (const [ssrc, ownerId] of this.webexSlideVideoSsrcToParticipant) {
          if (ownerId === id) this.webexSlideVideoSsrcToParticipant.delete(ssrc);
        }
        const live = callbacks?.getWebexLiveAudio?.() ?? {liveSsrcs: [], voicedSsrcs: []};
        this.updateWebexActiveSpeakerBindings(
          live.liveSsrcs,
          live.voicedSsrcs,
          callbacks?.nowPerf?.() ?? performance.now(),
        );
      }
      const status =
        node.status && typeof node.status === 'object'
          ? (node.status as Record<string, unknown>)
          : undefined;
      if (Array.isArray(status?.csis)) {
        for (const c of status.csis) {
          if (validCsi(c) && !this.webexSelfCsis.has(c)) webexDeviceFallbackCsis.push(c);
        }
      }
      if (Array.isArray(node.devices)) {
        for (const dev of node.devices.slice(0, 16)) {
          if (!dev || typeof dev !== 'object') continue;
          const devRec = dev as Record<string, unknown>;
          if (Array.isArray(devRec.csis)) {
            for (const c of devRec.csis) {
              if (validCsi(c) && !this.webexSelfCsis.has(c)) webexDeviceFallbackCsis.push(c);
            }
          }
          if (!Array.isArray(devRec.mediaSessions)) continue;
          for (const ms of devRec.mediaSessions.slice(0, 16)) {
            if (!ms || typeof ms !== 'object') continue;
            const msRec = ms as Record<string, unknown>;
            const csi = msRec.csi;
            if (!validCsi(csi)) continue;
            const mType = typeof msRec.mediaType === 'string' ? msRec.mediaType.toLowerCase() : '';
            const mContent =
              typeof msRec.mediaContent === 'string' ? msRec.mediaContent.toLowerCase() : '';
            if (mType === 'audio') {
              if (mContent === 'slides') {
                webexShareCsis.push(csi);
              } else {
                webexAudioCsis.push(csi);
              }
            } else if (mType === 'video') {
              if (mContent === 'slides') {
                webexShareVideoCsis.push(csi);
                this.cameraVideoCsis.delete(csi);
              } else if (this.cameraVideoCsis.size < 512) {
                this.cameraVideoCsis.add(csi);
              }
            }
          }
        }
      }
      if (node.state !== 'LEFT' && node.state !== 'REMOVED') {
        if (webexAudioCsis.length || webexShareCsis.length || webexShareVideoCsis.length) {
          let owned = this.webexParticipantOwnedCsis.get(id);
          if (!owned && this.webexParticipantOwnedCsis.size < 256) {
            owned = new Set<number>();
            this.webexParticipantOwnedCsis.set(id, owned);
          }
          if (owned) {
            for (const c of webexAudioCsis) if (owned.size < 64) owned.add(c);
            for (const c of webexShareCsis) if (owned.size < 64) owned.add(c);
            for (const c of webexShareVideoCsis) if (owned.size < 64) owned.add(c);
          }
        }
        if (webexDeviceFallbackCsis.length) {
          let devSet = this.webexParticipantDeviceCsis.get(id);
          if (!devSet && this.webexParticipantDeviceCsis.size < 256) {
            devSet = new Set<number>();
            this.webexParticipantDeviceCsis.set(id, devSet);
          }
          if (devSet) {
            for (const c of webexDeviceFallbackCsis) if (devSet.size < 64) devSet.add(c);
          }
        }
      }
    }

    const audioRaw = [
      ...(Array.isArray(node.audio_csis) ? node.audio_csis : []),
      ...(Array.isArray(node.audioCsis) ? node.audioCsis : []),
      ...(Array.isArray(node.ssrcs) ? node.ssrcs : []),
      ...(Array.isArray(node.csrcs) ? node.csrcs : []),
      ...teamsAudioCsis,
      ...webexAudioCsis,
      ...(validCsi(node.csi) ? [node.csi] : []),
      ...(validCsi(node.csrc) ? [node.csrc] : []),
      ...(validCsi(node.ssrc) ? [node.ssrc] : []),
      ...(validCsi(node.audioSsrc) ? [node.audioSsrc] : []),
      ...(validCsi(node.audio_ssrc) ? [node.audio_ssrc] : []),
    ].filter(validCsi);
    const shareRaw = [
      ...(Array.isArray(node.share_audio_csis) ? node.share_audio_csis : []),
      ...(Array.isArray(node.shareAudioCsis) ? node.shareAudioCsis : []),
      ...(Array.isArray(node.shareSsrcs) ? node.shareSsrcs : []),
      ...(validCsi(node.shareSsrc) ? [node.shareSsrc] : []),
      ...(validCsi(node.share_ssrc) ? [node.share_ssrc] : []),
      ...teamsShareCsis,
      ...webexShareCsis,
    ].filter(validCsi);
    const shareVideoRaw = [
      ...(Array.isArray(node.share_video_csis) ? node.share_video_csis : []),
      ...(Array.isArray(node.shareVideoCsis) ? node.shareVideoCsis : []),
      ...teamsShareVideoCsis,
      ...webexShareVideoCsis,
    ].filter(validCsi);
    const shareVideoTrackRaw = [
      ...(Array.isArray(node.share_video_track_ids) ? node.share_video_track_ids : []),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256);
    const shareVideoStreamRaw = [
      ...(Array.isArray(node.share_video_stream_ids) ? node.share_video_stream_ids : []),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256);
    const trackRaw = [
      node.track_id,
      node.trackId,
      node.audioTrackId,
      ...(Array.isArray(node.track_ids) ? node.track_ids : []),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256);
    const streamRaw = [
      node.stream_id,
      node.streamId,
      node.msid,
      ...(Array.isArray(node.stream_ids) ? node.stream_ids : []),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256);

    let entry = this.participants.get(id);
    if (
      !audioRaw.length &&
      !shareRaw.length &&
      !shareVideoRaw.length &&
      !shareVideoTrackRaw.length &&
      !shareVideoStreamRaw.length &&
      !trackRaw.length &&
      !streamRaw.length
    ) {
      if (entry && cleanedName && entry.participant_name !== cleanedName) {
        entry.participant_name = cleanedName;
        return true;
      }
      return false;
    }
    let changed = false;
    if (!entry) {
      this.totalParticipants++;
      if (this.participants.size >= 256) return false;
      entry = {
        participant_id: id,
        participant_name: null,
        audio_csis: new Set(),
        share_audio_csis: new Set(),
        share_video_csis: new Set(),
        share_video_track_ids: new Set(),
        share_video_stream_ids: new Set(),
        track_ids: new Set(),
        stream_ids: new Set(),
      };
      this.participants.set(id, entry);
      changed = true;
    }
    if (cleanedName && entry.participant_name !== cleanedName) {
      entry.participant_name = cleanedName;
      changed = true;
    }
    for (const csi of audioRaw) {
      if (entry.audio_csis.size < 64 && !entry.audio_csis.has(csi)) {
        entry.audio_csis.add(csi);
        changed = true;
      }
    }
    for (const csi of shareRaw) {
      if (entry.share_audio_csis.size < 64 && !entry.share_audio_csis.has(csi)) {
        entry.share_audio_csis.add(csi);
        changed = true;
      }
    }
    for (const csi of shareVideoRaw) {
      if (entry.share_video_csis.size < 64 && !entry.share_video_csis.has(csi)) {
        entry.share_video_csis.add(csi);
        changed = true;
      }
    }
    for (const tid of shareVideoTrackRaw) {
      if (entry.share_video_track_ids.size < 64 && !entry.share_video_track_ids.has(tid)) {
        entry.share_video_track_ids.add(tid);
        changed = true;
      }
    }
    for (const sid of shareVideoStreamRaw) {
      if (entry.share_video_stream_ids.size < 64 && !entry.share_video_stream_ids.has(sid)) {
        entry.share_video_stream_ids.add(sid);
        changed = true;
      }
    }
    for (const tid of trackRaw) {
      if (entry.track_ids.size < 64 && !entry.track_ids.has(tid)) {
        entry.track_ids.add(tid);
        changed = true;
      }
    }
    for (const sid of streamRaw) {
      if (entry.stream_ids.size < 64 && !entry.stream_ids.has(sid)) {
        entry.stream_ids.add(sid);
        changed = true;
      }
    }
    return changed;
  }

  ingestRemoteDescription(sdp: string, scanDom?: () => boolean): boolean {
    const parsed = parseRemoteSdp(sdp);
    if (!parsed) return false;
    this.sdpStats.descriptions++;
    this.sdpStats.audio_sections += parsed.audioSections;
    this.sdpStats.video_sections += parsed.videoSections;
    if (parsed.hasApplication) this.sdpHasApplication = true;
    for (const ssrc of parsed.ssrcs) {
      if (this.sdpStats.ssrcs.size < 256) this.sdpStats.ssrcs.add(ssrc);
    }
    for (const cname of parsed.cnames) {
      if (this.sdpStats.cnames.size < 256) this.sdpStats.cnames.add(cname);
    }
    for (const msid of parsed.msids) {
      if (this.sdpStats.msids.size < 256) this.sdpStats.msids.add(msid);
    }
    for (const mid of parsed.slideVideoMids) {
      if (this.meetSlideVideoMids.size < 128) this.meetSlideVideoMids.add(mid);
    }
    for (const streamId of parsed.slideVideoStreamIds) {
      if (this.meetSlideVideoStreamIds.size < 256) this.meetSlideVideoStreamIds.add(streamId);
      this.cameraVideoStreamIds.delete(streamId);
    }
    for (const trackId of parsed.slideVideoTrackIds) {
      if (this.meetSlideVideoTrackIds.size < 256) this.meetSlideVideoTrackIds.add(trackId);
      this.cameraVideoTrackIds.delete(trackId);
    }
    for (const ssrc of parsed.slideVideoSsrcs) {
      if (this.meetSlideVideoSsrcs.size < 256) this.meetSlideVideoSsrcs.add(ssrc);
      this.cameraVideoCsis.delete(ssrc);
    }
    for (const [cname, entry] of parsed.cnameEntries) {
      let group = this.sdpCnames.get(cname);
      if (!group && this.sdpCnames.size < 256) {
        group = {
          audio_ssrcs: new Set(),
          video_ssrcs: new Set(),
          stream_ids: new Set(),
          track_ids: new Set(),
        };
        this.sdpCnames.set(cname, group);
      }
      if (!group) continue;
      for (const s of entry.audioSsrcs) if (group.audio_ssrcs.size < 64) group.audio_ssrcs.add(s);
      for (const s of entry.videoSsrcs) if (group.video_ssrcs.size < 64) group.video_ssrcs.add(s);
      for (const id of entry.streamIds) if (group.stream_ids.size < 64) group.stream_ids.add(id);
      for (const id of entry.trackIds) if (group.track_ids.size < 64) group.track_ids.add(id);
    }
    for (const [ssrc, msid] of parsed.ssrcMsid) {
      if (this.meetSlideVideoSsrcs.has(ssrc)) {
        if (this.meetSlideVideoStreamIds.size < 256) this.meetSlideVideoStreamIds.add(msid.streamId);
        this.cameraVideoStreamIds.delete(msid.streamId);
        if (msid.trackId) {
          if (this.meetSlideVideoTrackIds.size < 256) this.meetSlideVideoTrackIds.add(msid.trackId);
          this.cameraVideoTrackIds.delete(msid.trackId);
        }
        continue;
      }
      const cname = parsed.ssrcCname.get(ssrc);
      const group = cname ? this.sdpCnames.get(cname) : undefined;
      if (group) {
        if (group.stream_ids.size < 64) group.stream_ids.add(msid.streamId);
        if (msid.trackId && group.track_ids.size < 64) group.track_ids.add(msid.trackId);
      }
    }
    let updated = scanDom ? scanDom() : false;
    for (const [cname, group] of this.sdpCnames) {
      if (
        !group.audio_ssrcs.size &&
        !group.video_ssrcs.size &&
        !group.stream_ids.size &&
        !group.track_ids.size
      ) {
        continue;
      }
      const matchedId =
        this.domNames.has(cname) || this.protoNames.has(cname) || this.participants.has(cname)
          ? cname
          : ([...group.stream_ids].find(
              (sid) =>
                this.domNames.has(sid) || this.protoNames.has(sid) || this.participants.has(sid),
            ) ??
            [...this.participants.values()].find((p) =>
              [...group.audio_ssrcs].some((s) => p.audio_csis.has(s)),
            )?.participant_id);
      if (matchedId) {
        const slideSsrcs = [...group.video_ssrcs].filter((s) => this.meetSlideVideoSsrcs.has(s));
        const slideStreamIds: string[] = [];
        const slideTrackIds: string[] = [];
        for (const s of slideSsrcs) {
          const m = parsed.ssrcMsid.get(s);
          if (m) {
            slideStreamIds.push(m.streamId);
            if (m.trackId) slideTrackIds.push(m.trackId);
          }
        }
        if (
          this.ingestParticipantRecord({
            participant_id: matchedId,
            participant_name: this.domNames.get(matchedId) ?? this.protoNames.get(matchedId) ?? null,
            audio_csis: [...group.audio_ssrcs],
            stream_ids: [...group.stream_ids],
            track_ids: [...group.track_ids],
            share_video_csis: slideSsrcs,
            share_video_stream_ids: slideStreamIds,
            share_video_track_ids: slideTrackIds,
          })
        ) {
          updated = true;
        }
      }
    }
    if (this.provider === 'zoom' && this.syncZoomSdpBindings()) updated = true;
    return updated;
  }

  registerMeetScreencastDevice(
    screencastDev: string,
    presenterDev: string,
    isKnownAudioParticipant?: (devId: string) => boolean,
  ): boolean {
    if (
      !screencastDev ||
      !presenterDev ||
      screencastDev === presenterDev ||
      this.ignoredParticipantIds.has(screencastDev) ||
      this.ignoredParticipantIds.has(presenterDev) ||
      isKnownAudioParticipant?.(screencastDev)
    ) {
      return false;
    }
    let changed = false;
    if (
      this.meetScreencastParent.size < 128 &&
      this.meetScreencastParent.get(screencastDev) !== presenterDev
    ) {
      this.meetScreencastParent.set(screencastDev, presenterDev);
      changed = true;
    }
    const existing = this.participants.get(screencastDev);
    if (existing) {
      const movedCsis = [...existing.audio_csis, ...existing.share_video_csis];
      for (const c of movedCsis) {
        if (this.meetSlideVideoSsrcs.size < 256) this.meetSlideVideoSsrcs.add(c);
        this.cameraVideoCsis.delete(c);
      }
      if (movedCsis.length > 0) {
        if (
          this.ingestParticipantRecord({
            participant_id: presenterDev,
            participant_name:
              this.participants.get(presenterDev)?.participant_name ??
              this.domNames.get(presenterDev) ??
              this.protoNames.get(presenterDev) ??
              existing.participant_name ??
              null,
            share_video_csis: movedCsis,
          })
        ) {
          changed = true;
        }
      }
      this.participants.delete(screencastDev);
      this.totalParticipants = Math.max(0, this.totalParticipants - 1);
      changed = true;
    }
    return changed;
  }

  private parseJsonText(
    text: string,
    stat: DataChannelStatEntry | undefined,
    callbacks: DataIngestCallbacks,
  ): boolean {
    const trimmed = unwrapJsonPayloadText(text);
    if (!trimmed) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return false;
    }
    if (stat) {
      stat.json_frames++;
      if (stat.wire_formats.size < 16) stat.wire_formats.add('json');
    }
    callbacks.onBeforeScan?.();
    const queue: unknown[] = [parsed];
    let updated = false;
    let visited = 0;
    const nowPerf = () => callbacks.nowPerf?.() ?? performance.now();
    const refreshWebexBindings = () => {
      const live = callbacks.getWebexLiveAudio?.() ?? {liveSsrcs: [], voicedSsrcs: []};
      return this.updateWebexActiveSpeakerBindings(live.liveSsrcs, live.voicedSsrcs, nowPerf());
    };

    while (queue.length && visited < 2048) {
      const current = queue.shift();
      visited++;
      if (Array.isArray(current)) {
        for (const item of current.slice(0, 256)) queue.push(item);
      } else if (current && typeof current === 'object') {
        const record = current as Record<string, unknown>;
        if (stat && stat.json_keys.size < 32) {
          for (const k of Object.keys(record)) {
            if (/^[a-zA-Z0-9_.-]{1,64}$/.test(k) && stat.json_keys.size < 32) {
              stat.json_keys.add(k);
            }
          }
        }
        if (this.provider === 'webex') {
          if (record.self && typeof record.self === 'object' && !Array.isArray(record.self)) {
            this.ingestWebexSelf(record.self as Record<string, unknown>);
          }
          if (
            record.msgType === 'multistream' &&
            record.payload &&
            typeof record.payload === 'object'
          ) {
            const outer = record.payload as Record<string, unknown>;
            if (
              outer.mediaFamily === 'AUDIO' &&
              (outer.mediaContent === 'MAIN' || outer.mediaContent === 'SLIDES') &&
              outer.payload &&
              typeof outer.payload === 'object'
            ) {
              const inner = outer.payload as Record<string, unknown>;
              const innerPayload =
                inner.payload && typeof inner.payload === 'object'
                  ? (inner.payload as Record<string, unknown>)
                  : undefined;
              if (inner.msgType === 'mediaRequest' && Array.isArray(innerPayload?.requests)) {
                for (const req of innerPayload.requests) {
                  if (!req || typeof req !== 'object') continue;
                  const pInfo = (req as Record<string, unknown>).policySpecificInfo;
                  const selfCsi =
                    pInfo && typeof pInfo === 'object'
                      ? (pInfo as Record<string, unknown>).csi
                      : undefined;
                  if (validCsi(selfCsi)) this.webexSelfCsis.add(selfCsi);
                }
              } else if (
                inner.msgType === 'mediaRequestStatus' &&
                Array.isArray(innerPayload?.streamStates)
              ) {
                for (const st of innerPayload.streamStates) {
                  if (!st || typeof st !== 'object') continue;
                  const stRec = st as Record<string, unknown>;
                  const idObj =
                    stRec.id && typeof stRec.id === 'object'
                      ? (stRec.id as Record<string, unknown>)
                      : undefined;
                  const slotSsrc = idObj?.ssrc;
                  const stCsi = stRec.csi;
                  if (validCsi(slotSsrc) && validCsi(stCsi)) {
                    if (this.webexSlotSsrcToCsi.size < 128) {
                      this.webexSlotSsrcToCsi.set(slotSsrc, stCsi);
                    }
                    const pid = this.findWebexParticipantByCsi(stCsi);
                    if (pid && pid !== this.webexSelfParticipantId) {
                      this.webexSsrcToParticipant.set(slotSsrc, pid);
                      updated = true;
                    }
                  }
                }
                if (refreshWebexBindings()) updated = true;
              } else if (
                inner.msgType === 'activeSpeakerNotification' &&
                Array.isArray(innerPayload?.csis)
              ) {
                const csis = innerPayload.csis.filter(
                  (c): c is number => validCsi(c) && !this.webexSelfCsis.has(c),
                );
                if (csis.length > 0) {
                  this.webexCurrentActiveSpeakerCsis = csis;
                  this.webexLastActiveSpeakerAt = nowPerf();
                  refreshWebexBindings();
                  updated = true;
                }
              }
            } else if (
              outer.mediaFamily === 'VIDEO' &&
              outer.payload &&
              typeof outer.payload === 'object'
            ) {
              const inner = outer.payload as Record<string, unknown>;
              const innerPayload =
                inner.payload && typeof inner.payload === 'object'
                  ? (inner.payload as Record<string, unknown>)
                  : undefined;
              const isSlides = String(outer.mediaContent ?? '').toUpperCase() === 'SLIDES';
              if (inner.msgType === 'mediaRequest' && Array.isArray(innerPayload?.requests)) {
                for (const req of innerPayload.requests) {
                  if (!req || typeof req !== 'object') continue;
                  const pInfo = (req as Record<string, unknown>).policySpecificInfo;
                  const selfCsi =
                    pInfo && typeof pInfo === 'object'
                      ? (pInfo as Record<string, unknown>).csi
                      : undefined;
                  if (validCsi(selfCsi)) this.webexSelfCsis.add(selfCsi);
                }
              } else if (
                inner.msgType === 'mediaRequestStatus' &&
                Array.isArray(innerPayload?.streamStates)
              ) {
                for (const st of innerPayload.streamStates) {
                  if (!st || typeof st !== 'object') continue;
                  const stRec = st as Record<string, unknown>;
                  const idObj =
                    stRec.id && typeof stRec.id === 'object'
                      ? (stRec.id as Record<string, unknown>)
                      : undefined;
                  const slotSsrc = idObj?.ssrc;
                  const stCsi = stRec.csi;
                  if (!validCsi(slotSsrc)) continue;
                  if (isSlides) {
                    const pid = validCsi(stCsi) ? this.findWebexParticipantByCsi(stCsi) : null;
                    if (pid && pid !== this.webexSelfParticipantId) {
                      this.webexSlideVideoSsrcToParticipant.set(slotSsrc, pid);
                      this.cameraVideoCsis.delete(slotSsrc);
                      for (const [entryId, entry] of this.participants) {
                        if (entryId === pid) {
                          if (entry.share_video_csis.size < 64) entry.share_video_csis.add(slotSsrc);
                        } else {
                          entry.share_video_csis.delete(slotSsrc);
                        }
                      }
                      updated = true;
                    } else {
                      this.webexSlideVideoSsrcToParticipant.delete(slotSsrc);
                    }
                  } else {
                    if (this.cameraVideoCsis.size < 512) this.cameraVideoCsis.add(slotSsrc);
                    this.webexSlideVideoSsrcToParticipant.delete(slotSsrc);
                    for (const entry of this.participants.values()) {
                      entry.share_video_csis.delete(slotSsrc);
                    }
                  }
                }
              }
            }
          }
        }
        if (this.provider === 'zoom' && typeof record.evt === 'number') {
          const zoomBody =
            record.body && typeof record.body === 'object' && !Array.isArray(record.body)
              ? (record.body as Record<string, unknown>)
              : undefined;
          if (record.evt === 4098 && zoomBody) {
            const rawSelf = zoomBody.userID ?? zoomBody.userId;
            if (
              (typeof rawSelf === 'number' && Number.isFinite(rawSelf)) ||
              (typeof rawSelf === 'string' && rawSelf.trim())
            ) {
              const selfId = String(rawSelf).trim();
              this.zoomSelfUserId = selfId;
              if (this.markIgnoredParticipant(selfId)) updated = true;
              for (const [ssrc, pid] of this.zoomAudioSsrcToParticipant) {
                if (pid === selfId) this.zoomAudioSsrcToParticipant.delete(ssrc);
              }
              if (this.zoomActiveSharePresenterId === selfId) this.zoomActiveSharePresenterId = null;
            }
          } else if (record.evt === 7937 && zoomBody) {
            const handleZoomUser = (item: unknown) => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) return;
              const u = item as Record<string, unknown>;
              const rawUid = u.id ?? u.userId ?? u.userID;
              if (
                !(typeof rawUid === 'number' && Number.isFinite(rawUid)) &&
                !(typeof rawUid === 'string' && rawUid.trim())
              ) {
                return;
              }
              const pid = String(rawUid).trim();
              if (!pid || pid === this.zoomSelfUserId || this.ignoredParticipantIds.has(pid)) return;
              const decodedName =
                decodeZoomDisplayName(u.dn2) ??
                (typeof u.dn === 'string' && u.dn.trim() && u.dn.trim().length <= 200
                  ? u.dn.trim()
                  : null) ??
                (typeof u.userName === 'string' &&
                u.userName.trim() &&
                u.userName.trim().length <= 200
                  ? u.userName.trim()
                  : null) ??
                (typeof u.displayName === 'string' &&
                u.displayName.trim() &&
                u.displayName.trim().length <= 200
                  ? u.displayName.trim()
                  : null);
              if (decodedName && this.isIgnoredName(decodedName)) {
                if (this.markIgnoredParticipant(pid)) updated = true;
                for (const [ssrc, ownerId] of this.zoomAudioSsrcToParticipant) {
                  if (ownerId === pid) this.zoomAudioSsrcToParticipant.delete(ssrc);
                }
                return;
              }
              if (decodedName && (this.protoNames.size < 256 || this.protoNames.has(pid))) {
                this.protoNames.set(pid, decodedName);
              }
              const audioSsrc = u.audioSsrc;
              if (
                validCsi(audioSsrc) &&
                (this.zoomAudioSsrcToParticipant.size < 512 ||
                  this.zoomAudioSsrcToParticipant.has(audioSsrc))
              ) {
                this.zoomAudioSsrcToParticipant.set(audioSsrc, pid);
              }
              if (
                this.ingestParticipantRecord({
                  participant_id: pid,
                  participant_name:
                    decodedName ?? this.protoNames.get(pid) ?? this.domNames.get(pid) ?? null,
                  ...(validCsi(audioSsrc) ? {audio_csis: [audioSsrc]} : {}),
                })
              ) {
                updated = true;
              }
            };
            if (Array.isArray(zoomBody.add)) {
              for (const item of zoomBody.add.slice(0, 256)) handleZoomUser(item);
            }
            if (Array.isArray(zoomBody.update)) {
              for (const item of zoomBody.update.slice(0, 256)) handleZoomUser(item);
            }
            if (Array.isArray(zoomBody.remove)) {
              for (const item of zoomBody.remove.slice(0, 256)) {
                const rawUid =
                  item && typeof item === 'object' ? (item as Record<string, unknown>).id : item;
                if (
                  (typeof rawUid === 'number' && Number.isFinite(rawUid)) ||
                  (typeof rawUid === 'string' && rawUid.trim())
                ) {
                  const pid = String(rawUid).trim();
                  for (const [ssrc, ownerId] of this.zoomAudioSsrcToParticipant) {
                    if (ownerId === pid) this.zoomAudioSsrcToParticipant.delete(ssrc);
                  }
                  if (this.zoomActiveSharePresenterId === pid) {
                    this.zoomActiveSharePresenterId = null;
                  }
                }
              }
            }
            if (this.syncZoomSdpBindings()) updated = true;
          } else if (record.evt === 20225 && zoomBody) {
            this.zoomSawShareEvent = true;
            const activeStatus = zoomBody.bStatus === 1 || zoomBody.bStatus === true;
            const rawActive = zoomBody.activeNodeID ?? zoomBody.activeNodeId;
            const activeId =
              typeof rawActive === 'number' && Number.isFinite(rawActive) && rawActive > 0
                ? String(rawActive)
                : typeof rawActive === 'string' && rawActive.trim() && rawActive.trim() !== '0'
                  ? rawActive.trim()
                  : null;
            if (
              activeStatus &&
              activeId &&
              activeId !== this.zoomSelfUserId &&
              !this.ignoredParticipantIds.has(activeId)
            ) {
              this.zoomActiveSharePresenterId = activeId;
            } else if (zoomBody.bStatus === 0 || zoomBody.bStatus === false || !activeId) {
              this.zoomActiveSharePresenterId = null;
            }
          }
        }
        if (this.ingestParticipantRecord(record, callbacks)) {
          callbacks.onParticipantsUpdated?.();
          updated = true;
        }
        const explicitChatText = record.chatMessage ?? record.chat_text ?? record.messageText;
        const chatBodyCandidate =
          explicitChatText ??
          record.text ??
          record.content ??
          record.msg ??
          (typeof record.body === 'string' &&
          !record.body.startsWith('{') &&
          !record.body.startsWith('[') &&
          !record.body.startsWith('H4sI')
            ? record.body
            : undefined);
        if (typeof chatBodyCandidate === 'string') {
          const isOptOut = isChatOptOutMessage(chatBodyCandidate, explicitChatText !== undefined);
          const pauseCmd = parseChatPauseCommand(chatBodyCandidate);
          if (isOptOut || pauseCmd) {
            const fromObj =
              record.from && typeof record.from === 'object'
                ? (record.from as Record<string, unknown>)
                : undefined;
            const senderObj =
              record.sender && typeof record.sender === 'object'
                ? (record.sender as Record<string, unknown>)
                : undefined;
            const userObj =
              (fromObj?.user && typeof fromObj.user === 'object'
                ? (fromObj.user as Record<string, unknown>)
                : undefined) ??
              (senderObj?.user && typeof senderObj.user === 'object'
                ? (senderObj.user as Record<string, unknown>)
                : undefined);
            const sId = [
              record.senderId,
              record.sender_id,
              record.participantId,
              record.participant_id,
              record.authorId,
              record.author_id,
              record.userId,
              record.user_id,
              record.fromId,
              fromObj?.id,
              senderObj?.id,
              userObj?.id,
            ].find(
              (v) =>
                (typeof v === 'string' && v.trim()) ||
                (typeof v === 'number' && Number.isFinite(v)),
            );
            const sName = [
              record.senderName,
              record.sender_name,
              record.displayName,
              record.display_name,
              record.authorName,
              record.author_name,
              record.userName,
              record.user_name,
              record.imDisplayName,
              fromObj?.name,
              fromObj?.displayName,
              senderObj?.name,
              senderObj?.displayName,
              userObj?.displayName,
            ].find((v): v is string => typeof v === 'string' && Boolean(v.trim()));
            const resolvedId = sId !== undefined ? String(sId) : null;
            const resolvedName = sName ?? null;
            if (isOptOut && callbacks.onOptOut?.(resolvedId, resolvedName)) {
              updated = true;
            }
            if (pauseCmd && callbacks.onPauseCommand?.(pauseCmd === 'pause', resolvedId, resolvedName)) {
              updated = true;
            }
          }
        }
        const nestedJsonKeys =
          this.provider === 'zoom'
            ? (['message', 'body', 'data'] as const)
            : (['message', 'body'] as const);
        for (const b64Key of nestedJsonKeys) {
          const b64Val = record[b64Key];
          if (typeof b64Val === 'string' && b64Val.startsWith('H4sI') && b64Val.length <= 262144) {
            try {
              const bin = atob(b64Val);
              const gz = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
              if (stat && stat.wire_formats.size < 16) stat.wire_formats.add('gzip');
              void decompressPayload(gz, 'gzip').then((out) => {
                if (out && this.processPayloadBytes(out, stat, callbacks)) {
                  callbacks.onParticipantsUpdated?.();
                }
              });
            } catch {
              // ignore invalid base64
            }
          } else if (
            typeof b64Val === 'string' &&
            (b64Val.startsWith('{') || b64Val.startsWith('['))
          ) {
            if (this.parseJsonText(b64Val, stat, callbacks)) updated = true;
          }
        }
        for (const key of [
          'participants',
          'participant',
          'locus',
          'sources',
          'roster',
          'members',
          'endpoints',
          'data',
          'payload',
          'mediaNegotiation',
          'result',
          'entitys',
          'entities',
        ]) {
          const child = record[key];
          if (child && typeof child === 'object') {
            queue.push(child);
            if (
              !Array.isArray(child) &&
              (key === 'participants' || key === 'members' || key === 'sources')
            ) {
              for (const [mapKey, item] of Object.entries(child as Record<string, unknown>).slice(
                0,
                256,
              )) {
                if (item && typeof item === 'object' && !Array.isArray(item)) {
                  const itemRec = item as Record<string, unknown>;
                  queue.push(itemRec.participant_id ? itemRec : {participant_id: mapKey, ...itemRec});
                }
              }
            }
          }
        }
      }
    }
    if (updated && this.provider === 'webex') refreshWebexBindings();
    return updated;
  }

  private parseProtobufPayload(
    bytes: Uint8Array,
    stat: DataChannelStatEntry | undefined,
    callbacks: DataIngestCallbacks,
    depth = 0,
  ): {updated: boolean; deviceIds: string[]; csis: number[]} {
    if (depth > 8 || bytes.byteLength < 2 || bytes.byteLength > 262144) {
      return {updated: false, deviceIds: [], csis: []};
    }
    const scan = scanProtobufFields(bytes, depth, (decoded) =>
      this.parseJsonText(decoded, stat, callbacks),
    );
    let updated = scan.jsonMatched;
    const {strings, ints} = scan;
    if (depth === 0 && stat && scan.fields.length > 0) {
      if (stat.wire_formats.size < 16) stat.wire_formats.add('protobuf');
      for (const sig of scan.fields) {
        if (stat.protobuf_fields.size < 32) stat.protobuf_fields.add(sig);
      }
    }
    const childDeviceIds: string[] = [];
    const childCsis: number[] = [];
    for (const slice of scan.submessages) {
      const sub = this.parseProtobufPayload(slice, stat, callbacks, depth + 1);
      if (sub.updated) updated = true;
      for (const d of sub.deviceIds) {
        if (childDeviceIds.length < 16 && !childDeviceIds.includes(d)) childDeviceIds.push(d);
      }
      for (const c of sub.csis) {
        if (childCsis.length < 32 && !childCsis.includes(c)) childCsis.push(c);
      }
    }
    const isDeviceId = (s: string) =>
      this.domNames.has(s) ||
      this.protoNames.has(s) ||
      this.participants.has(s) ||
      /^(?:spaces\/[^/\s]+\/)?devices\/[^/\s]+$/.test(s);
    const matchedIds = [...new Set(strings.filter(isDeviceId))];
    if (strings.length > 0) {
      callbacks.onBeforeScan?.();
      if (this.provider === 'google_meet') {
        if (matchedIds.length === 2) {
          const [firstDev, secondDev] = matchedIds;
          const [screencastDev, presenterDev] =
            callbacks.isKnownAudioParticipant?.(firstDev) &&
            !callbacks.isKnownAudioParticipant?.(secondDev)
              ? [secondDev, firstDev]
              : [firstDev, secondDev];
          if (
            this.registerMeetScreencastDevice(
              screencastDev,
              presenterDev,
              callbacks.isKnownAudioParticipant,
            )
          ) {
            updated = true;
          }
        } else if (matchedIds.length === 1) {
          const selfDev = matchedIds[0];
          const otherChildDevs = childDeviceIds.filter((d) => d !== selfDev);
          if (otherChildDevs.length === 1 && !callbacks.isKnownAudioParticipant?.(selfDev)) {
            const presenterDev = otherChildDevs[0];
            if (
              this.registerMeetScreencastDevice(
                selfDev,
                presenterDev,
                callbacks.isKnownAudioParticipant,
              )
            ) {
              updated = true;
            }
            const allDevCsis = [...new Set([...ints, ...childCsis])];
            if (allDevCsis.length > 0) {
              for (const c of allDevCsis) {
                if (this.meetSlideVideoSsrcs.size < 256) this.meetSlideVideoSsrcs.add(c);
                this.cameraVideoCsis.delete(c);
              }
              if (
                this.ingestParticipantRecord({
                  participant_id: presenterDev,
                  participant_name:
                    this.domNames.get(presenterDev) ?? this.protoNames.get(presenterDev) ?? null,
                  share_video_csis: allDevCsis,
                })
              ) {
                updated = true;
              }
            }
          }
        }
      }
      const matchedId = matchedIds.length === 1 ? matchedIds[0] : null;
      const isNameCandidate = (s: string, excludeA?: string | null, excludeB?: string | null) =>
        isProtobufNameCandidate(s, isDeviceId, excludeA, excludeB);
      const optOutStr = strings.find((s) => isChatOptOutMessage(s, false));
      const pauseStr = strings.find((s) => parseChatPauseCommand(s) !== null);
      const chatCommandStr = optOutStr ?? pauseStr;
      if (chatCommandStr && matchedIds.length <= 1) {
        const senderNameCandidate =
          (matchedId
            ? (this.domNames.get(matchedId) ??
              this.protoNames.get(matchedId) ??
              this.participants.get(matchedId)?.participant_name)
            : null) ??
          strings.find((s) => isNameCandidate(s, chatCommandStr, matchedId)) ??
          null;
        if (optOutStr && callbacks.onOptOut?.(matchedId, senderNameCandidate)) {
          updated = true;
        }
        if (pauseStr) {
          const cmd = parseChatPauseCommand(pauseStr);
          if (cmd && callbacks.onPauseCommand?.(cmd === 'pause', matchedId, senderNameCandidate)) {
            updated = true;
          }
        }
      }
      if (matchedId && !this.ignoredParticipantIds.has(matchedId)) {
        const screencastPresenter = this.meetScreencastParent.get(matchedId);
        if (screencastPresenter) {
          if (ints.length > 0) {
            for (const c of ints) {
              if (this.meetSlideVideoSsrcs.size < 256) this.meetSlideVideoSsrcs.add(c);
              this.cameraVideoCsis.delete(c);
            }
            if (
              this.ingestParticipantRecord({
                participant_id: screencastPresenter,
                participant_name:
                  this.domNames.get(screencastPresenter) ??
                  this.protoNames.get(screencastPresenter) ??
                  null,
                share_video_csis: ints,
              })
            ) {
              updated = true;
            }
          }
        } else {
          const protoName =
            strings.find((s) => isNameCandidate(s, matchedId, chatCommandStr)) ?? null;
          if (protoName && this.isIgnoredName(protoName)) {
            if (!this.domNames.has(matchedId) && !this.protoNames.has(matchedId)) {
              this.ignoredParticipantIds.add(matchedId);
              this.participants.delete(matchedId);
            }
          } else {
            if (protoName && !this.domNames.has(matchedId) && !this.protoNames.has(matchedId)) {
              if (this.protoNames.size < 256) this.protoNames.set(matchedId, protoName);
              const existing = this.participants.get(matchedId);
              if (existing && !existing.participant_name) {
                existing.participant_name = protoName;
                updated = true;
              }
            }
            if (ints.length > 0) {
              const candidateName =
                this.domNames.get(matchedId) ?? this.protoNames.get(matchedId) ?? null;
              if (
                this.ingestParticipantRecord({
                  participant_id: matchedId,
                  participant_name: candidateName,
                  audio_csis: ints,
                })
              ) {
                updated = true;
              }
            }
          }
        }
      }
    }
    const allSeenDevices = [...new Set([...matchedIds, ...childDeviceIds])].slice(0, 16);
    const allSeenCsis = [...new Set([...ints, ...childCsis])].slice(0, 32);
    return {updated, deviceIds: allSeenDevices, csis: allSeenCsis};
  }

  private processPayloadBytes(
    bytes: Uint8Array,
    stat: DataChannelStatEntry | undefined,
    callbacks: DataIngestCallbacks,
  ): boolean {
    if (bytes.byteLength > 262144) return false;
    const text = new TextDecoder().decode(bytes);
    if (this.parseJsonText(text, stat, callbacks)) {
      return true;
    }
    return this.parseProtobufPayload(bytes, stat, callbacks, 0).updated;
  }

  ingestDataMessage(input: unknown, callbacks: DataIngestCallbacks = {}): boolean {
    let raw = input;
    let label = 'default';
    let readyState = 'open';
    if (
      input &&
      typeof input === 'object' &&
      !(input instanceof ArrayBuffer) &&
      !ArrayBuffer.isView(input) &&
      '__meetChannel' in (input as Record<string, unknown>)
    ) {
      const env = input as {__meetChannel: string; readyState?: string; data: unknown};
      label = env.__meetChannel || 'default';
      readyState = env.readyState || 'open';
      raw = env.data;
    }
    const stat = this.getChannelStat(label, readyState);
    if (typeof raw === 'string') {
      if (stat) {
        stat.text_frames++;
        if (stat.wire_formats.size < 16) stat.wire_formats.add('utf8');
      }
      return this.parseJsonText(raw, stat, callbacks);
    }
    let bytes: Uint8Array | null = null;
    if (raw instanceof ArrayBuffer) {
      if (stat) stat.binary_frames++;
      if (raw.byteLength <= 262144) bytes = new Uint8Array(raw);
    } else if (ArrayBuffer.isView(raw)) {
      if (stat) stat.binary_frames++;
      if (raw.byteLength <= 262144) {
        bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      }
    }
    if (!bytes || !bytes.byteLength) return false;
    if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      if (stat && stat.wire_formats.size < 16) stat.wire_formats.add('gzip');
      void decompressPayload(bytes, 'gzip').then((out) => {
        if (out && this.processPayloadBytes(out, stat, callbacks)) {
          callbacks.onParticipantsUpdated?.();
        }
      });
      return false;
    }
    if (
      bytes.byteLength >= 2 &&
      bytes[0] === 0x78 &&
      (bytes[1] === 0x01 || bytes[1] === 0x5e || bytes[1] === 0x9c || bytes[1] === 0xda)
    ) {
      if (stat && stat.wire_formats.size < 16) stat.wire_formats.add('zlib');
      void decompressPayload(bytes, 'deflate').then((out) => {
        if (out && this.processPayloadBytes(out, stat, callbacks)) {
          callbacks.onParticipantsUpdated?.();
        }
      });
      return false;
    }
    return this.processPayloadBytes(bytes, stat, callbacks);
  }

  resolveAudioReceiver(input: AudioReceiverResolveInput): {
    binding: ResolvedAudioBinding;
    clearPrevious: boolean;
  } {
    const unbound: ResolvedAudioBinding = {
      csi: null,
      signaled_participant_id: null,
      participant_name: null,
      source_kind: 'speaker',
      bound: false,
    };
    if (!this.participants.size) {
      return {binding: unbound, clearPrevious: false};
    }

    const {trackId, streamIds, rawCsrcs, rawSsrcs, lastFrame, hookedMeta, previous} = input;
    const csrcInfo = classifyRecentRtpSources(rawCsrcs);
    const activeRecentCsrcs = csrcInfo.onlySilent ? [] : csrcInfo.sources.filter(validCsi);
    const csrcs = [
      ...new Set(
        activeRecentCsrcs.length > 0
          ? activeRecentCsrcs
          : csrcInfo.onlySilent
            ? []
            : (Array.isArray(lastFrame?.contributing_sources)
                ? (lastFrame.contributing_sources as number[])
                : (hookedMeta?.csrcs ?? [])
              ).filter(validCsi),
      ),
    ];
    const ssrcInfo = classifyRecentRtpSources(rawSsrcs);
    const allowSilentSsrc = rawCsrcs.length === 0 && !previous;
    const activeRecentSsrcs =
      ssrcInfo.onlySilent && !allowSilentSsrc ? [] : ssrcInfo.sources.filter(validCsi);
    const ssrcs = [
      ...new Set(
        activeRecentSsrcs.length > 0
          ? activeRecentSsrcs
          : ssrcInfo.onlySilent && !allowSilentSsrc
            ? []
            : (validCsi(lastFrame?.synchronization_source)
                ? [lastFrame.synchronization_source]
                : validCsi(hookedMeta?.ssrc)
                  ? [hookedMeta.ssrc]
                  : []
              ).filter(validCsi),
      ),
    ];

    const matchByCsi = (candidates: number[]) => {
      const hits: {
        id: string;
        name: string | null;
        kind: 'speaker' | 'share_audio';
        csi: number;
      }[] = [];
      for (const csi of candidates) {
        for (const p of this.participants.values()) {
          if (p.audio_csis.has(csi)) {
            hits.push({id: p.participant_id, name: p.participant_name, kind: 'speaker', csi});
          }
          if (p.share_audio_csis.has(csi)) {
            hits.push({id: p.participant_id, name: p.participant_name, kind: 'share_audio', csi});
          }
        }
      }
      if (!hits.length) return null;
      const first = hits[0];
      if (hits.every((h) => h.id === first.id && h.kind === first.kind)) return first;
      return 'ambiguous' as const;
    };

    if (csrcs.length > 0) {
      const csrcMatch = matchByCsi(csrcs);
      if (csrcMatch === 'ambiguous') {
        return {binding: unbound, clearPrevious: true};
      }
      if (csrcMatch) {
        return {
          binding: {
            csi: csrcMatch.csi,
            signaled_participant_id: csrcMatch.id,
            participant_name: csrcMatch.name,
            source_kind: csrcMatch.kind,
            bound: true,
          },
          clearPrevious: false,
        };
      }
      if (csrcs.length > 1) {
        return {binding: unbound, clearPrevious: true};
      }
    }
    if (ssrcs.length > 0) {
      const ssrcMatch = matchByCsi(ssrcs);
      if (ssrcMatch === 'ambiguous') {
        return {binding: unbound, clearPrevious: true};
      }
      if (ssrcMatch) {
        return {
          binding: {
            csi: ssrcMatch.csi,
            signaled_participant_id: ssrcMatch.id,
            participant_name: ssrcMatch.name,
            source_kind: ssrcMatch.kind,
            bound: true,
          },
          clearPrevious: false,
        };
      }
    }

    const trackMatches = [...this.participants.values()].filter(
      (p) => p.track_ids.has(trackId) || streamIds.some((sid) => p.stream_ids.has(sid)),
    );
    if (trackMatches.length === 1) {
      const p = trackMatches[0];
      const firstCsi = [...p.audio_csis][0] ?? null;
      return {
        binding: {
          csi: firstCsi,
          signaled_participant_id: p.participant_id,
          participant_name: p.participant_name,
          source_kind: 'speaker',
          bound: true,
        },
        clearPrevious: false,
      };
    }

    if (this.provider === 'zoom' && streamIds.length > 0) {
      const zoomMatches = new Map<string, {pid: string; name: string | null; csi: number}>();
      for (const sid of streamIds) {
        const zSsrc = extractZoomAudioSsrcFromStreamId(sid);
        if (zSsrc === null) continue;
        const pid = this.zoomAudioSsrcToParticipant.get(zSsrc);
        if (!pid || pid === this.zoomSelfUserId || this.ignoredParticipantIds.has(pid)) continue;
        const name =
          this.participants.get(pid)?.participant_name ??
          this.protoNames.get(pid) ??
          this.domNames.get(pid) ??
          null;
        zoomMatches.set(pid, {pid, name, csi: zSsrc});
      }
      if (zoomMatches.size === 1) {
        const hit = [...zoomMatches.values()][0];
        this.ingestParticipantRecord({
          participant_id: hit.pid,
          participant_name: hit.name,
          audio_csis: [hit.csi, ...ssrcs],
          stream_ids: streamIds,
          track_ids: [trackId],
        });
        return {
          binding: {
            csi: hit.csi,
            signaled_participant_id: hit.pid,
            participant_name: this.participants.get(hit.pid)?.participant_name ?? hit.name,
            source_kind: 'speaker',
            bound: true,
          },
          clearPrevious: false,
        };
      }
    }

    if (previous && csrcs.length === 0 && previous.signaled_participant_id) {
      const latestParticipant = this.participants.get(previous.signaled_participant_id);
      return {
        binding: {
          ...previous,
          participant_name: latestParticipant?.participant_name ?? previous.participant_name,
        },
        clearPrevious: false,
      };
    }
    return {binding: unbound, clearPrevious: false};
  }

  resolveShareCandidate<TReceiver>(
    candidates: ShareVideoCandidate<TReceiver>[],
    isOptedOut: (participantId: string, participantName: string | null) => boolean,
  ): ShareResolution<TReceiver> {
    if (!candidates.length) return {kind: 'none'};

    let sawOptedOut = false;
    for (const {receiver, mid, trackId, streamIds, csrcs, ssrcs} of candidates) {
      const allCsis = [...new Set([...csrcs, ...ssrcs])];
      if (allCsis.some((c) => this.cameraVideoCsis.has(c) || this.webexSelfCsis.has(c))) continue;

      const hasPositiveShareCsi = allCsis.some((c) => {
        if (this.provider === 'google_meet' && this.meetSlideVideoSsrcs.has(c)) return true;
        if (this.provider === 'webex' && this.webexSlideVideoSsrcToParticipant.has(c)) return true;
        for (const p of this.participants.values()) {
          if (p.share_video_csis.has(c)) return true;
        }
        return false;
      });
      if (!hasPositiveShareCsi) {
        if (this.cameraVideoTrackIds.has(trackId)) continue;
        if (streamIds.some((sid) => this.cameraVideoStreamIds.has(sid))) continue;
      }

      let matchedOwners: {participant_id: string; participant_name: string | null}[] = [];
      if (this.provider === 'teams') {
        const owners = new Map<string, string | null>();
        for (const p of this.participants.values()) {
          if (this.ignoredParticipantIds.has(p.participant_id)) continue;
          if (
            allCsis.some((c) => p.share_video_csis.has(c)) ||
            p.share_video_track_ids.has(trackId) ||
            streamIds.some((sid) => p.share_video_stream_ids.has(sid))
          ) {
            owners.set(p.participant_id, p.participant_name);
          }
        }
        matchedOwners = [...owners.entries()].map(([participant_id, participant_name]) => ({
          participant_id,
          participant_name,
        }));
      } else if (this.provider === 'webex') {
        const owners = new Map<string, string | null>();
        for (const c of allCsis) {
          const mappedPid = this.webexSlideVideoSsrcToParticipant.get(c);
          if (
            mappedPid &&
            mappedPid !== this.webexSelfParticipantId &&
            !this.ignoredParticipantIds.has(mappedPid)
          ) {
            const entry = this.participants.get(mappedPid);
            owners.set(
              mappedPid,
              entry?.participant_name ??
                this.domNames.get(mappedPid) ??
                this.protoNames.get(mappedPid) ??
                null,
            );
          }
          for (const p of this.participants.values()) {
            if (
              p.participant_id === this.webexSelfParticipantId ||
              this.ignoredParticipantIds.has(p.participant_id)
            ) {
              continue;
            }
            if (p.share_video_csis.has(c)) {
              owners.set(p.participant_id, p.participant_name);
            }
          }
        }
        matchedOwners = [...owners.entries()].map(([participant_id, participant_name]) => ({
          participant_id,
          participant_name,
        }));
      } else if (this.provider === 'google_meet') {
        const isPositivelySlides =
          (mid !== null && this.meetSlideVideoMids.has(mid)) ||
          this.meetSlideVideoTrackIds.has(trackId) ||
          streamIds.some((sid) => this.meetSlideVideoStreamIds.has(sid)) ||
          allCsis.some((c) => this.meetSlideVideoSsrcs.has(c));
        if (!isPositivelySlides) continue;

        const owners = new Map<string, string | null>();
        for (const p of this.participants.values()) {
          if (this.ignoredParticipantIds.has(p.participant_id)) continue;
          if (
            allCsis.some((c) => p.share_video_csis.has(c)) ||
            p.share_video_track_ids.has(trackId) ||
            streamIds.some((sid) => p.share_video_stream_ids.has(sid))
          ) {
            owners.set(p.participant_id, p.participant_name);
          }
        }
        if (owners.size === 0 && allCsis.length > 0) {
          for (const [cname, group] of this.sdpCnames) {
            if (!allCsis.some((c) => group.video_ssrcs.has(c))) continue;
            for (const p of this.participants.values()) {
              if (this.ignoredParticipantIds.has(p.participant_id)) continue;
              if (
                p.participant_id === cname ||
                [...group.audio_ssrcs].some((a) => p.audio_csis.has(a)) ||
                [...group.stream_ids].some((s) => p.stream_ids.has(s))
              ) {
                owners.set(p.participant_id, p.participant_name);
              }
            }
          }
        }
        matchedOwners = [...owners.entries()].map(([participant_id, participant_name]) => ({
          participant_id,
          participant_name,
        }));
      }

      if (matchedOwners.length === 1) {
        const owner = matchedOwners[0];
        const resolvedName =
          owner.participant_name ??
          this.domNames.get(owner.participant_id) ??
          this.protoNames.get(owner.participant_id) ??
          null;
        if (isOptedOut(owner.participant_id, resolvedName)) {
          sawOptedOut = true;
          continue;
        }
        return {
          kind: 'admitted',
          receiver,
          participant_id: owner.participant_id,
          participant_name: resolvedName,
        };
      }
    }

    if (sawOptedOut) return {kind: 'opted_out'};
    return {kind: 'unverified'};
  }

  resolveZoomRosterByPresenter(
    presenterId: string | null,
    presenterName: string | null,
  ): {participant_id: string; participant_name: string | null} | null {
    const roster = new Map<string, string | null>();
    for (const p of this.participants.values()) {
      if (this.ignoredParticipantIds.has(p.participant_id)) continue;
      roster.set(
        p.participant_id,
        p.participant_name ??
          this.domNames.get(p.participant_id) ??
          this.protoNames.get(p.participant_id) ??
          null,
      );
    }
    for (const [pid, name] of this.domNames) {
      if (!this.ignoredParticipantIds.has(pid) && !this.isIgnoredName(name) && !roster.has(pid)) {
        roster.set(pid, name);
      }
    }
    for (const [pid, name] of this.protoNames) {
      if (!this.ignoredParticipantIds.has(pid) && !this.isIgnoredName(name) && !roster.has(pid)) {
        roster.set(pid, name);
      }
    }
    if (presenterId && roster.has(presenterId)) {
      return {participant_id: presenterId, participant_name: roster.get(presenterId) ?? presenterName};
    }
    if (!presenterName) return null;
    const target = presenterName.trim().toLowerCase();
    if (!target || this.isIgnoredName(presenterName)) return null;
    const matches: {participant_id: string; participant_name: string | null}[] = [];
    for (const [pid, name] of roster) {
      if (name && name.trim().toLowerCase() === target) {
        matches.push({participant_id: pid, participant_name: name});
      }
    }
    return matches.length === 1 ? matches[0] : null;
  }

  inspectParticipantSources(
    chatState: ChatControlState,
    domMetrics: {everSawDomParticipants: boolean; liveDomCount: number},
  ): ParticipantSourcesSnapshot {
    return {
      available: this.participants.size > 0,
      total: this.totalParticipants,
      truncated: this.totalParticipants > 256,
      ...(domMetrics.everSawDomParticipants || this.domNames.size > 0
        ? {dom_participants: domMetrics.liveDomCount}
        : {}),
      ...chatState.snapshot(),
      sources: [...this.participants.values()].slice(0, 256).map((p) => ({
        participant_id: p.participant_id,
        ...(p.participant_name ? {participant_name: p.participant_name} : {}),
        audio_csis: [...p.audio_csis].slice(0, 64),
        share_audio_csis: [...p.share_audio_csis].slice(0, 64),
      })),
    };
  }

  inspectDataChannels(): DataChannelSnapshot[] {
    return [...this.channelStats.entries()].slice(0, 32).map(([label, s]) => ({
      label,
      ready_state: s.ready_state,
      text_frames: s.text_frames,
      binary_frames: s.binary_frames,
      json_frames: s.json_frames,
      json_keys: [...s.json_keys].slice(0, 32),
      wire_formats: [...s.wire_formats].slice(0, 16),
      protobuf_fields: [...s.protobuf_fields].slice(0, 32),
    }));
  }

  inspectSdp(): SdpSnapshot {
    return {
      descriptions: this.sdpStats.descriptions,
      audio_sections: this.sdpStats.audio_sections,
      video_sections: this.sdpStats.video_sections,
      ssrc_count: this.sdpStats.ssrcs.size,
      cname_count: this.sdpStats.cnames.size,
      msid_count: this.sdpStats.msids.size,
    };
  }
}
