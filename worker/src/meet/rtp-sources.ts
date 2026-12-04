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
    const ts = typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) ? item.timestamp : null;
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
      // On pooled SFU receivers (Teams/Meet), getContributingSources() keeps CSRCs
      // from prior RTP packets for up to 10 s. Two CSRCs are only genuinely mixed
      // when they share the latest RTP packet timestamp (or fall within <1 Opus frame
      // when rtpTimestamp is omitted); sequential 20 ms handoff packets belong strictly
      // to the newest speaker.
      const withRtpTs = freshVoiced.filter(
        (item) => typeof item.rtpTimestamp === 'number' && Number.isFinite(item.rtpTimestamp) && item.rtpTimestamp > 0,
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

export function isProtobufSubmessage(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 2) return false;
  let offset = 0, tags = 0, hasControlByte = false;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      hasControlByte = true;
      break;
    }
  }
  const readVarint = (): number | null => {
    let result = 0, shift = 0;
    while (offset < bytes.byteLength && shift < 64) {
      const b = bytes[offset++];
      result += (b & 0x7f) * (2 ** shift);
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
