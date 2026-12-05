import {validCsi} from './chat-commands.js';

export type SdpMsid = {streamId: string; trackId?: string};

export type SdpCnameEntry = {
  audioSsrcs: number[];
  videoSsrcs: number[];
  streamIds: string[];
  trackIds: string[];
};

export type ParsedRemoteSdp = {
  audioSections: number;
  videoSections: number;
  hasApplication: boolean;
  ssrcs: number[];
  cnames: string[];
  msids: string[];
  ssrcCname: Map<number, string>;
  ssrcMsid: Map<number, SdpMsid>;
  cnameEntries: Map<string, SdpCnameEntry>;
  slideVideoMids: string[];
  slideVideoSsrcs: number[];
  slideVideoStreamIds: string[];
  slideVideoTrackIds: string[];
};

export function parseRemoteSdp(sdp: string): ParsedRemoteSdp | null {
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

  const normalizedCnames = new Map<string, SdpCnameEntry>();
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
