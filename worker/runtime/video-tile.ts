import type {Frame, Page} from 'playwright';
import {teamsOrigins} from '../src/teams-url.js';
import {buildVideoTileCopy, type VideoTileCopy} from './video-tile-copy.js';

export type VideoTileSegment = {
  speaker: string;
  text: string;
  start: number;
};

export type VideoTilePatch = {
  participation?: string;
  paused?: boolean;
  asrLanguage?: string;
  segments?: VideoTileSegment[];
  optedOut?: string[];
};

export type VideoTileMetadata = {
  locale: string;
  invitedBy: string | null;
  meetingTitle: string | null;
  asrLanguage?: string | null;
};

type InitTileConfig = {
  provider: 'google_meet' | 'webex' | 'teams' | 'zoom';
  meetingUrl: string;
  teamsOrigins: string[];
  invitedBy: string | null;
  meetingTitle: string | null;
  asrLanguage: string | null;
  copy: VideoTileCopy;
};

declare global {
  interface Window {
    meetVideoTile?: {
      update: (patch: VideoTilePatch) => void;
      reportAudioActivity: (level: number, speakerName?: string | null) => void;
      reportOptOutActivity?: (level: number) => void;
      stop: () => void;
      getSnapshot: () => {
        frameCount: number;
        participation: string;
        paused: boolean;
        optOutActive: boolean;
        asrLanguage: string;
        audioActive: boolean;
        audioLevel: number;
        activeSpeaker: string | null;
        segmentCount: number;
        lastRenderedText: string;
        activeTracks: number;
        issuedVirtualTracks: number;
      };
      canvas: HTMLCanvasElement;
    };
  }
}

// Serialized into the browser page via Playwright's addInitScript(fn, arg):
// keep all browser helpers self-contained inside this function.
function browserInitVideoTile(cfg: InitTileConfig) {
  (globalThis as Record<string, unknown>).__name ??= (fn: unknown) => fn;

  const isTrustedTileOrigin = (): boolean => {
    const isZoomHost =
      location.protocol === 'https:' &&
      !location.port &&
      (location.hostname === 'zoom.us' || location.hostname.endsWith('.zoom.us'));
    if (cfg.provider === 'webex') {
      // Webex creates its meeting iframe with ?preload=true and promotes that
      // exact document in-place without reloading, so install must match both.
      return (
        location.origin === 'https://web.webex.com' &&
        /^\/(?:meeting|guest-join-meeting)$/.test(location.pathname)
      );
    }
    if (cfg.provider === 'teams') {
      return window === window.top && cfg.teamsOrigins.includes(location.origin);
    }
    if (cfg.provider === 'zoom') {
      return window === window.top && isZoomHost;
    }
    return (
      window === window.top &&
      location.origin === 'https://meet.google.com' &&
      location.pathname.replace(/^\/meet\//, '/') ===
        new URL(cfg.meetingUrl).pathname.replace(/^\/meet\//, '/')
    );
  };
  if (!isTrustedTileOrigin()) return;

  const copy = cfg.copy;
  const WIDTH = 1280;
  const HEIGHT = 720;
  const PAD_X = 84;
  const CONTENT_W = WIDTH - PAD_X * 2;
  const CONTENT_RIGHT = PAD_X + CONTENT_W;
  const CENTER_X = WIDTH / 2;
  const FONT_SANS =
    'system-ui, -apple-system, "Noto Sans", "Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Sans CJK KR", "Noto Sans Arabic", "Noto Sans Thai", "Noto Sans Devanagari", "Liberation Sans", "DejaVu Sans", sans-serif';
  const FONT_MONO = '"Liberation Mono", "DejaVu Sans Mono", ui-monospace, monospace';

  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext('2d');

  let participation = 'joining';
  let paused = false;
  let asrLanguage = cfg.asrLanguage || 'auto';
  let segments: VideoTileSegment[] = [];
  let frameCount = 0;
  let lastRenderedText = '';
  let liveAudioLevel = 0;
  let lastVoiceAt = -Infinity;
  let lastOptOutVoiceAt = -Infinity;
  let activeSpeaker: string | null = null;
  let activeSpeakerUntil = -Infinity;
  const optedOutNorm = new Set<string>();
  const liveTracks = new Set<MediaStreamTrack>();
  let issuedVirtualTracks = 0;

  const isSpeakerOptedOut = (name?: string | null): boolean => {
    if (!optedOutNorm.size || !name) return false;
    const clean = name.trim().toLowerCase();
    return Boolean(clean && optedOutNorm.has(clean));
  };

  const sampleRtpAudioLevel = (): {
    level: number;
    speaker: string | null;
    optedOutSpeaking: boolean;
  } => {
    let maxLevel = 0;
    let optedOutSpeaking = false;
    const nowPerf = performance.now();
    const meetReceivers = (
      window as unknown as {
        meetCaptureReceivers?: {
          connections?: Set<RTCPeerConnection>;
          isReceiverOptedOut?: (recv: RTCRtpReceiver) => boolean;
        };
      }
    ).meetCaptureReceivers;
    const conns = meetReceivers?.connections;
    const isRecvOptedOut = meetReceivers?.isReceiverOptedOut;
    if (conns) {
      for (const pc of conns) {
        if (pc.connectionState === 'closed') continue;
        for (const recv of pc.getReceivers()) {
          if (recv.track?.kind !== 'audio' || recv.track.readyState !== 'live' || recv.track.muted) {
            continue;
          }
          const recvOptedOut = Boolean(isRecvOptedOut?.(recv));
          for (const src of [...recv.getSynchronizationSources(), ...recv.getContributingSources()]) {
            if (
              typeof src.timestamp === 'number' &&
              nowPerf - src.timestamp <= 500 &&
              typeof src.audioLevel === 'number' &&
              Number.isFinite(src.audioLevel)
            ) {
              const boosted = Math.min(1, src.audioLevel * 3.2);
              if (recvOptedOut) {
                if (boosted >= 0.02) optedOutSpeaking = true;
              } else if (boosted > maxLevel) {
                maxLevel = boosted;
              }
            }
          }
        }
      }
    }
    return {level: maxLevel, speaker: null, optedOutSpeaking};
  };

  const roundRect = (
    c: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ) => {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  };

  const speakerInitials = (name: string): string => {
    const cleaned = name.replace(/\(.*?\)/g, '').trim();
    const parts = cleaned.split(/[\s._-]+/).filter(Boolean);
    if (parts.length === 0) return 'T';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  };

  const formatTimestamp = (sec: number): string => {
    const total = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    const mins = Math.floor(total / 60);
    const rem = total % 60;
    const hrs = Math.floor(mins / 60);
    if (hrs > 0) {
      return `${String(hrs).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  };

  const truncateText = (c: CanvasRenderingContext2D, text: string, maxW: number): string => {
    if (c.measureText(text).width <= maxW) return text;
    let out = text;
    while (out.length > 1 && c.measureText(out + '…').width > maxW) {
      out = out.slice(0, -1);
    }
    return out.trimEnd() + '…';
  };

  const wrapLines = (
    c: CanvasRenderingContext2D,
    text: string,
    maxW: number,
    maxLines: number,
  ): string[] => {
    const words = text.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const lines: string[] = [];
    let current = '';
    const pushOversizedToken = (token: string) => {
      let chunk = '';
      for (const ch of Array.from(token)) {
        const next = chunk + ch;
        if (chunk && c.measureText(next).width > maxW) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk = next;
        }
      }
      current = chunk;
    };
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (c.measureText(candidate).width <= maxW) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        if (c.measureText(word).width > maxW) {
          pushOversizedToken(word);
        } else {
          current = word;
        }
      }
    }
    if (current) lines.push(current);
    if (lines.length <= maxLines) return lines;
    const tail = lines.slice(lines.length - maxLines);
    tail[0] = '… ' + tail[0];
    if (c.measureText(tail[0]).width > maxW) {
      tail[0] = truncateText(c, tail[0], maxW);
    }
    return tail;
  };

  type FrameView = {
    pulse: number;
    isJoining: boolean;
    inLobby: boolean;
    isPendingEntry: boolean;
    isPausedActive: boolean;
    voiceActive: boolean;
    isOptOutSpeakingActive: boolean;
    isAmberState: boolean;
    shownLevel: number;
    currentSpeaker: string | null;
    latest: VideoTileSegment | null;
  };

  const drawHeader = (c: CanvasRenderingContext2D, view: FrameView) => {
    c.textAlign = 'left';
    c.direction = copy.dir;
    const logoX = PAD_X;
    const logoY = 44;
    const logoSize = 48;
    const drawMeetMark = (x: number, y: number, size: number) => {
      const paths: Array<[string, string]> = [
        ['M28,260L200,346L200,364L28,278Z', '#1b4183'],
        ['M200,346L372,260L372,278L200,364Z', '#112c5c'],
        ['M200,174L372,260L200,346L28,260Z', '#12264a'],
        ['M100,39L116,31L300,123L284,131Z', '#5ab4ff'],
        ['M284,131L300,123L300,293L284,301Z', '#2a7fd6'],
        ['M226,272L242,264L190,294L174,302Z', '#205ea5'],
        ['M100,39L284,131L284,301L226,272L174,302L174,246L100,209Z', '#bfe0f7'],
        ['M122,96L262,166L262,192L122,122Z', '#112c5c'],
        ['M122,141L210,185L210,211L122,167Z', '#112c5c'],
      ];
      c.save();
      c.translate(x, y);
      c.scale(size / 400, size / 400);
      for (const [d, fill] of paths) {
        c.fillStyle = fill;
        c.fill(new Path2D(d));
      }
      c.restore();
    };
    drawMeetMark(logoX, logoY, logoSize);

    const statusText = view.inLobby
      ? copy.statusWaitingLobby
      : view.isJoining
        ? copy.statusJoining
        : view.isPausedActive
          ? 'Off the Record'
          : view.isOptOutSpeakingActive
            ? 'Opt-out'
            : copy.statusRecordingActive;
    c.font = `700 21px ${FONT_SANS}`;
    const pillW = c.measureText(statusText).width + 52;
    const pillH = 44;
    const pillX = CONTENT_RIGHT - pillW;
    const pillY = 46;

    roundRect(c, pillX, pillY, pillW, pillH, 22);
    c.fillStyle = view.isAmberState ? 'rgba(245, 158, 11, 0.16)' : 'rgba(42, 127, 214, 0.20)';
    c.fill();
    c.lineWidth = 1.25;
    c.strokeStyle = view.isAmberState ? 'rgba(251, 191, 36, 0.46)' : 'rgba(90, 180, 255, 0.48)';
    c.stroke();

    const dotX = pillX + 22;
    const dotY = pillY + pillH / 2;
    if (view.voiceActive || view.isAmberState) {
      c.beginPath();
      c.arc(dotX, dotY, 8.5, 0, Math.PI * 2);
      c.fillStyle = view.isAmberState
        ? `rgba(251, 191, 36, ${(0.28 * view.pulse).toFixed(2)})`
        : `rgba(90, 180, 255, ${(0.34 * view.pulse).toFixed(2)})`;
      c.fill();
    }
    c.beginPath();
    c.arc(dotX, dotY, 5, 0, Math.PI * 2);
    c.fillStyle = view.isAmberState ? '#fbbf24' : '#5ab4ff';
    c.fill();

    c.textBaseline = 'alphabetic';
    c.fillStyle = view.isAmberState ? '#fef3c7' : '#bfe0f7';
    c.fillText(statusText, pillX + 36, pillY + 29);

    const titleX = logoX + logoSize + 16;
    const headerTextMaxW = Math.max(240, pillX - titleX - 24);
    c.fillStyle = '#fafaf9';
    c.font = `700 27px ${FONT_SANS}`;
    c.direction = 'ltr';
    c.fillText('mAIstack meet', titleX, 68);
    c.direction = copy.dir;

    const metaParts: string[] = [];
    if (cfg.meetingTitle) metaParts.push(cfg.meetingTitle);
    if (cfg.invitedBy) metaParts.push(`${copy.invitedByPrefix} ${cfg.invitedBy}`);
    if (asrLanguage && asrLanguage !== 'auto' && asrLanguage !== '*') {
      metaParts.push(asrLanguage.replace(/,/g, ' + '));
    }
    if (metaParts.length === 0) metaParts.push(copy.defaultSubtitle);
    const metaLine =
      copy.dir === 'rtl'
        ? metaParts.map((part) => `\u2068${part}\u2069`).join('  ·  ')
        : metaParts.join('  ·  ');
    c.font = `400 17px ${FONT_SANS}`;
    c.fillStyle = '#a8a29e';
    c.fillText(truncateText(c, metaLine, headerTextMaxW), titleX, 92);
  };

  const drawCommandBand = (c: CanvasRenderingContext2D, isPausedActive: boolean) => {
    const stripY = 120;
    const stripH = 68;
    if (isPausedActive) {
      c.fillStyle = 'rgba(245, 158, 11, 0.08)';
      c.fillRect(PAD_X, stripY, CONTENT_W, stripH);
    }
    c.strokeStyle = isPausedActive ? 'rgba(251, 191, 36, 0.34)' : 'rgba(255, 255, 255, 0.09)';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(PAD_X, stripY);
    c.lineTo(CONTENT_RIGHT, stripY);
    c.moveTo(PAD_X, stripY + stripH);
    c.lineTo(CONTENT_RIGHT, stripY + stripH);
    c.stroke();

    const drawKeycap = (x: number, centerY: number, label: string, highlightAmber = false): number => {
      c.direction = 'ltr';
      c.textAlign = 'left';
      c.font = `700 21.5px ${FONT_MONO}`;
      const kw = c.measureText(label).width + 24;
      const kh = 34;
      roundRect(c, x, centerY - kh / 2, kw, kh, 7);
      c.fillStyle = highlightAmber ? 'rgba(245, 158, 11, 0.20)' : 'rgba(255, 255, 255, 0.07)';
      c.fill();
      c.lineWidth = 1;
      c.strokeStyle = highlightAmber ? 'rgba(251, 191, 36, 0.48)' : 'rgba(255, 255, 255, 0.18)';
      c.stroke();
      c.fillStyle = highlightAmber ? '#fde68a' : '#fafaf9';
      c.fillText(label, x + 12, centerY + 7.5);
      c.direction = copy.dir;
      return kw;
    };

    const cmdCenterY = stripY + stripH / 2;
    let lx = PAD_X;
    lx += drawKeycap(lx, cmdCenterY, 'no') + 8;
    lx += drawKeycap(lx, cmdCenterY, 'opt out') + 14;

    const rightDesc = isPausedActive ? copy.cmdResumeInChat : copy.cmdOffTheRecord;
    c.font = `500 18.5px ${FONT_SANS}`;
    const rightDescW = c.measureText(rightDesc).width;
    c.font = `700 21.5px ${FONT_MONO}`;
    const k1Label = isPausedActive ? '#resume' : '#pause';
    const k2Label = isPausedActive ? copy.cmdResumeAlt : '#resume';
    const k1W = c.measureText(k1Label).width + 24;
    const k2W = isPausedActive && !copy.cmdResumeAlt ? 0 : c.measureText(k2Label).width + 24;
    const totalRightW = k1W + (k2W ? 8 + k2W : 0) + 14 + rightDescW;
    const rx = Math.max(lx + 180, CONTENT_RIGHT - totalRightW);

    c.font = `500 18.5px ${FONT_SANS}`;
    c.fillStyle = '#d6d3d1';
    c.textAlign = 'left';
    c.fillText(truncateText(c, copy.cmdExcludeVoice, Math.max(120, rx - lx - 20)), lx, cmdCenterY + 6.5);

    let rCursor = rx;
    rCursor += drawKeycap(rCursor, cmdCenterY, k1Label, isPausedActive) + 8;
    if (k2W > 0) {
      rCursor += drawKeycap(rCursor, cmdCenterY, k2Label, isPausedActive) + 14;
    } else {
      rCursor += 6;
    }
    c.font = `500 18.5px ${FONT_SANS}`;
    c.fillStyle = isPausedActive ? '#fde68a' : '#d6d3d1';
    c.textAlign = 'left';
    c.fillText(
      truncateText(c, rightDesc, Math.max(100, CONTENT_RIGHT - rCursor)),
      rCursor,
      cmdCenterY + 6.5,
    );
  };

  const drawPausedStage = (c: CanvasRenderingContext2D) => {
    const boxW = 860;
    const boxH = 316;
    const boxX = (WIDTH - boxW) / 2;
    const boxY = 232;
    roundRect(c, boxX, boxY, boxW, boxH, 16);
    c.fillStyle = 'rgba(245, 158, 11, 0.08)';
    c.fill();
    c.lineWidth = 1.25;
    c.strokeStyle = 'rgba(251, 191, 36, 0.38)';
    c.stroke();

    const badgeSize = 56;
    const badgeX = CENTER_X - badgeSize / 2;
    const badgeY = boxY + 32;
    roundRect(c, badgeX, badgeY, badgeSize, badgeSize, 14);
    c.fillStyle = 'rgba(245, 158, 11, 0.18)';
    c.fill();
    c.strokeStyle = 'rgba(251, 191, 36, 0.52)';
    c.lineWidth = 1;
    c.stroke();

    c.fillStyle = '#fbbf24';
    roundRect(c, CENTER_X - 10, badgeY + 16, 7, 24, 3);
    c.fill();
    roundRect(c, CENTER_X + 3, badgeY + 16, 7, 24, 3);
    c.fill();

    c.textAlign = 'center';
    c.direction = copy.dir;
    c.font = `700 28px ${FONT_SANS}`;
    c.fillStyle = '#fef3c7';
    c.fillText(truncateText(c, copy.pausedHeadline, boxW - 72), CENTER_X, badgeY + badgeSize + 44);

    c.font = `400 18.5px ${FONT_SANS}`;
    c.fillStyle = '#d6d3d1';
    const pausedBodyLines = wrapLines(c, copy.pausedBody, boxW - 96, 2);
    for (let i = 0; i < pausedBodyLines.length; i++) {
      c.fillText(pausedBodyLines[i], CENTER_X, badgeY + badgeSize + 78 + i * 26);
    }

    const pHorizY = boxY + boxH - 64;
    c.strokeStyle = 'rgba(251, 191, 36, 0.34)';
    c.lineWidth = 1.5;
    c.setLineDash([8, 8]);
    c.beginPath();
    c.moveTo(boxX + 64, pHorizY);
    c.lineTo(boxX + boxW - 64, pHorizY);
    c.stroke();
    c.setLineDash([]);

    c.font = `600 16.5px ${FONT_SANS}`;
    c.fillStyle = '#fde68a';
    c.fillText(copy.pausedFooter, CENTER_X, pHorizY + 32);
    c.textAlign = 'left';
    lastRenderedText = copy.pausedHeadline;
  };

  const drawLatestStatementStrip = (c: CanvasRenderingContext2D, latest: VideoTileSegment) => {
    const quoteRuleY = 486;
    c.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(PAD_X, quoteRuleY);
    c.lineTo(CONTENT_RIGHT, quoteRuleY);
    c.stroke();

    const spkRaw = latest.speaker || copy.participantFallback;
    const isRtl = copy.dir === 'rtl';
    const avR = 15;
    const avCx = isRtl ? CONTENT_RIGHT - avR : PAD_X + avR;
    const avCy = 524;
    c.beginPath();
    c.arc(avCx, avCy, avR, 0, Math.PI * 2);
    c.fillStyle = 'rgba(42, 127, 214, 0.20)';
    c.fill();
    c.lineWidth = 1;
    c.strokeStyle = 'rgba(90, 180, 255, 0.48)';
    c.stroke();

    c.textAlign = 'center';
    c.font = `600 12px ${FONT_SANS}`;
    c.fillStyle = '#bfe0f7';
    c.fillText(speakerInitials(spkRaw), avCx, avCy + 4.5);

    const textX = isRtl ? CONTENT_RIGHT - avR * 2 - 14 : PAD_X + avR * 2 + 14;
    const quoteMaxW = isRtl ? textX - PAD_X : CONTENT_RIGHT - textX;
    c.textAlign = isRtl ? 'right' : 'left';
    c.font = `500 15.5px ${FONT_MONO}`;
    c.fillStyle = '#78716c';
    const metaSpeaker = isRtl
      ? `\u2068${truncateText(c, spkRaw, 320)}\u2069 · \u2066${formatTimestamp(latest.start)}\u2069`
      : `${formatTimestamp(latest.start)} · ${truncateText(c, spkRaw, 320)}`;
    c.fillText(metaSpeaker, textX, 514);

    c.font = `400 20.5px ${FONT_SANS}`;
    c.fillStyle = '#d6d3d1';
    c.direction = copy.dir;
    const quoteLines = wrapLines(
      c,
      `${copy.quoteOpen}${latest.text}${copy.quoteClose}`,
      quoteMaxW,
      2,
    );
    for (let l = 0; l < quoteLines.length; l++) {
      c.fillText(quoteLines[l], textX, 544 + l * 28);
    }
    c.textAlign = 'left';

    lastRenderedText = `${latest.speaker}: ${latest.text}`;
  };

  const drawAcousticHorizonStage = (c: CanvasRenderingContext2D, view: FrameView) => {
    const prominentSpeaker =
      view.currentSpeaker || (view.latest?.speaker ? view.latest.speaker : null);
    const headlineY = 308;
    const sublineY = 344;
    const horizonY = 408;

    c.textAlign = 'center';
    if (view.isPendingEntry) {
      c.font = `700 38px ${FONT_SANS}`;
      c.fillStyle = '#fef3c7';
      const lobbyTitle = view.inLobby ? copy.lobbyTitle : copy.connectingTitle;
      c.fillText(lobbyTitle, CENTER_X, headlineY);
      c.font = `400 18.5px ${FONT_SANS}`;
      c.fillStyle = '#a8a29e';
      c.fillText(copy.pendingSubline, CENTER_X, sublineY);
      lastRenderedText = lobbyTitle;
    } else if (view.isOptOutSpeakingActive) {
      c.font = `700 48px ${FONT_SANS}`;
      c.fillStyle = '#fef3c7';
      c.fillText('Opt-out', CENTER_X, headlineY);
      c.font = `500 18.5px ${FONT_SANS}`;
      c.fillStyle = '#fbbf24';
      c.fillText(copy.optOutSubline, CENTER_X, sublineY);
      lastRenderedText = 'Opt-out';
    } else if (view.voiceActive) {
      const spkHeadline = prominentSpeaker || copy.recordingAudio;
      c.font = `700 48px ${FONT_SANS}`;
      c.fillStyle = '#fafaf9';
      c.fillText(truncateText(c, spkHeadline, CONTENT_W - 80), CENTER_X, headlineY);
      c.font = `500 18.5px ${FONT_SANS}`;
      c.fillStyle = '#5ab4ff';
      c.fillText(
        prominentSpeaker ? copy.speakingSubline : copy.transcribingSubline,
        CENTER_X,
        sublineY,
      );
      if (!view.latest) {
        lastRenderedText = prominentSpeaker
          ? `${copy.recordingAudio} · ${prominentSpeaker}`
          : spkHeadline;
      }
    } else if (view.latest) {
      const spkHeadline = view.latest.speaker || copy.participantFallback;
      c.font = `700 42px ${FONT_SANS}`;
      c.fillStyle = '#e7e5e4';
      c.fillText(truncateText(c, spkHeadline, CONTENT_W - 80), CENTER_X, headlineY);
      c.font = `400 18px ${FONT_SANS}`;
      c.fillStyle = '#a8a29e';
      c.fillText(
        `${copy.lastSpeakerPrefix} (${formatTimestamp(view.latest.start)}) · ${copy.lastSpeakerSuffix}`,
        CENTER_X,
        sublineY,
      );
    } else {
      c.font = `600 36px ${FONT_SANS}`;
      c.fillStyle = '#f5f5f4';
      c.fillText(copy.readyTitle, CENTER_X, headlineY);
      c.font = `400 18.5px ${FONT_SANS}`;
      c.fillStyle = '#a8a29e';
      c.fillText(copy.readySubline, CENTER_X, sublineY);
      lastRenderedText = copy.readyTitle;
    }
    c.textAlign = 'left';

    const waveHeights = [12, 20, 32, 46, 56, 62, 56, 46, 32, 20, 12];
    const barSpacing = 13;
    const clusterHalfW = ((waveHeights.length - 1) * barSpacing) / 2 + 24;
    c.strokeStyle =
      view.isPendingEntry || view.isOptOutSpeakingActive
        ? 'rgba(251, 191, 36, 0.28)'
        : view.voiceActive
          ? 'rgba(90, 180, 255, 0.44)'
          : 'rgba(90, 180, 255, 0.22)';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(PAD_X, horizonY);
    c.lineTo(CENTER_X - clusterHalfW, horizonY);
    c.moveTo(CENTER_X + clusterHalfW, horizonY);
    c.lineTo(CONTENT_RIGHT, horizonY);
    c.stroke();

    c.lineWidth = 4.2;
    c.lineCap = 'round';
    for (let i = 0; i < waveHeights.length; i++) {
      const bx = CENTER_X - ((waveHeights.length - 1) * barSpacing) / 2 + i * barSpacing;
      let bh = 6;
      if (view.voiceActive) {
        const harmonic = 0.62 + 0.38 * Math.sin(frameCount * 1.45 + i * 0.75);
        bh = Math.max(8, Math.min(62, waveHeights[i] * view.shownLevel * harmonic));
        c.strokeStyle = '#5ab4ff';
      } else if (view.isOptOutSpeakingActive) {
        bh = 6;
        c.strokeStyle = 'rgba(251, 191, 36, 0.42)';
      } else if (view.isPendingEntry) {
        bh = Math.max(6, waveHeights[i] * 0.26 * (0.7 + 0.3 * Math.sin(frameCount * 0.6 + i * 0.8)));
        c.strokeStyle = 'rgba(251, 191, 36, 0.52)';
      } else {
        bh = i % 2 === 0 ? 6 : 10;
        c.strokeStyle = 'rgba(90, 180, 255, 0.36)';
      }
      c.beginPath();
      c.moveTo(bx, horizonY - bh / 2);
      c.lineTo(bx, horizonY + bh / 2);
      c.stroke();
    }

    if (view.latest && !view.isOptOutSpeakingActive) {
      drawLatestStatementStrip(c, view.latest);
    }
  };

  const renderFrame = () => {
    if (!ctx) return;
    frameCount += 1;

    const bgGrad = ctx.createLinearGradient(0, 0, 0, HEIGHT);
    bgGrad.addColorStop(0, '#111113');
    bgGrad.addColorStop(1, '#151518');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);

    const nowPerf = performance.now();
    const isJoining = participation === 'joining' || participation === 'preparing';
    const inLobby = participation === 'waiting_admission';
    const isPendingEntry = isJoining || inLobby;
    const isPausedActive = paused && !isPendingEntry;
    const voiceActive =
      !isPausedActive &&
      !isPendingEntry &&
      (liveAudioLevel >= 0.02 || nowPerf - lastVoiceAt <= 650);
    const isOptOutSpeakingActive =
      !isPausedActive &&
      !isPendingEntry &&
      !voiceActive &&
      nowPerf - lastOptOutVoiceAt <= 1200;
    const entries = segments.slice(-8);
    const view: FrameView = {
      pulse: 0.55 + 0.45 * Math.sin(frameCount * 0.65),
      isJoining,
      inLobby,
      isPendingEntry,
      isPausedActive,
      voiceActive,
      isOptOutSpeakingActive,
      isAmberState: isPendingEntry || isPausedActive || isOptOutSpeakingActive,
      shownLevel: voiceActive ? Math.max(0.22, liveAudioLevel) : 0,
      currentSpeaker:
        voiceActive && nowPerf <= activeSpeakerUntil && activeSpeaker ? activeSpeaker : null,
      latest: entries.length > 0 ? entries[entries.length - 1] : null,
    };

    ctx.direction = copy.dir;
    drawHeader(ctx, view);
    drawCommandBand(ctx, view.isPausedActive);
    if (view.isPausedActive) {
      drawPausedStage(ctx);
    } else {
      drawAcousticHorizonStage(ctx, view);
    }
  };

  let lastSignature = '';
  let masterStream: MediaStream | null = null;
  let baseTrack: CanvasCaptureMediaStreamTrack | null = null;
  const burstTimers = new Set<number>();

  const emitFrame = () => {
    renderFrame();
    baseTrack?.requestFrame?.();
  };

  const clearBurstTimers = () => {
    for (const timer of burstTimers) {
      window.clearTimeout(timer);
    }
    burstTimers.clear();
  };

  const flushFrameBurst = () => {
    clearBurstTimers();
    emitFrame();
    for (const delay of [80, 180, 340]) {
      const timer = window.setTimeout(() => {
        burstTimers.delete(timer);
        emitFrame();
      }, delay);
      burstTimers.add(timer);
    }
  };

  renderFrame();
  let lastIdleEmitAt = performance.now();
  let wasVoiceActiveOnTile = false;
  let wasOptOutActiveOnTile = false;
  const intervalId = window.setInterval(() => {
    const nowPerf = performance.now();
    const rtp = sampleRtpAudioLevel();
    if (rtp.level > liveAudioLevel) {
      liveAudioLevel = rtp.level;
    } else {
      liveAudioLevel = liveAudioLevel * 0.58;
      if (liveAudioLevel < 0.008) liveAudioLevel = 0;
    }
    if (liveAudioLevel >= 0.02) {
      lastVoiceAt = nowPerf;
    } else if (rtp.optedOutSpeaking && !paused) {
      lastOptOutVoiceAt = nowPerf;
    }
    const voiceNow =
      !paused &&
      participation !== 'joining' &&
      participation !== 'preparing' &&
      participation !== 'waiting_admission' &&
      (liveAudioLevel >= 0.02 || nowPerf - lastVoiceAt <= 650);
    const optOutNow =
      !paused &&
      !voiceNow &&
      participation !== 'joining' &&
      participation !== 'preparing' &&
      participation !== 'waiting_admission' &&
      nowPerf - lastOptOutVoiceAt <= 1200;
    if (
      voiceNow ||
      wasVoiceActiveOnTile ||
      optOutNow ||
      wasOptOutActiveOnTile ||
      nowPerf - lastIdleEmitAt >= 1000
    ) {
      wasVoiceActiveOnTile = voiceNow;
      wasOptOutActiveOnTile = optOutNow;
      lastIdleEmitAt = nowPerf;
      emitFrame();
    }
  }, 250);

  const installVirtualCameraDevices = () => {
    const decorateVirtualVideoTrack = (track: MediaStreamTrack): MediaStreamTrack => {
      const tagged = track as MediaStreamTrack & {__meetVirtualVideo?: boolean};
      tagged.__meetVirtualVideo = true;
      track.contentHint = 'detail';
      Object.defineProperty(track, 'label', {
        configurable: true,
        get: () => 'mAIstack meet Live-Protokoll (16:9)',
      });
      const origGetSettings = track.getSettings.bind(track);
      track.getSettings = () =>
        ({
          ...origGetSettings(),
          deviceId: 'meet-virtual-camera',
          groupId: 'meet-virtual-group',
          width: WIDTH,
          height: HEIGHT,
          aspectRatio: WIDTH / HEIGHT,
          frameRate: 8,
          resizeMode: 'none',
        }) as MediaTrackSettings;
      track.getCapabilities = () =>
        ({
          aspectRatio: {min: WIDTH / HEIGHT, max: WIDTH / HEIGHT},
          deviceId: 'meet-virtual-camera',
          frameRate: {min: 1, max: 30},
          groupId: 'meet-virtual-group',
          height: {min: HEIGHT, max: HEIGHT},
          width: {min: WIDTH, max: WIDTH},
          resizeMode: ['none'],
        }) as unknown as MediaTrackCapabilities;
      track.applyConstraints = async (constraints?: MediaTrackConstraints) => {
        if (constraints && typeof constraints === 'object') {
          const ar = constraints.aspectRatio;
          const exactAr =
            typeof ar === 'number'
              ? null
              : ar && typeof ar === 'object' && typeof ar.exact === 'number'
                ? ar.exact
                : null;
          const wObj = constraints.width;
          const hObj = constraints.height;
          const exactW =
            wObj && typeof wObj === 'object' && typeof wObj.exact === 'number' ? wObj.exact : null;
          const exactH =
            hObj && typeof hObj === 'object' && typeof hObj.exact === 'number' ? hObj.exact : null;
          if (
            (exactAr !== null && exactAr < 1) ||
            (exactW !== null && exactH !== null && exactW < exactH)
          ) {
            throw new DOMException('16:9 widescreen required', 'OverconstrainedError');
          }
        }
      };
      const origClone = track.clone.bind(track);
      track.clone = () => decorateVirtualVideoTrack(origClone());
      const origStop = track.stop.bind(track);
      track.stop = () => {
        liveTracks.delete(track);
        origStop();
      };
      liveTracks.add(track);
      return track;
    };

    const virtualCamDevice = {
      deviceId: 'meet-virtual-camera',
      kind: 'videoinput' as MediaDeviceKind,
      label: 'mAIstack meet Live-Protokoll',
      groupId: 'meet-virtual-group',
      toJSON() {
        return {
          deviceId: this.deviceId,
          kind: this.kind,
          label: this.label,
          groupId: this.groupId,
        };
      },
    } as MediaDeviceInfo;

    navigator.mediaDevices.enumerateDevices = async () => [virtualCamDevice];
    navigator.mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
      if (!constraints || constraints.audio || !constraints.video) {
        throw new DOMException('Requested device not found', 'NotFoundError');
      }
      if (!baseTrack || baseTrack.readyState !== 'live') {
        masterStream = canvas.captureStream(8);
        baseTrack = masterStream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
      }
      const cloned = decorateVirtualVideoTrack(baseTrack.clone());
      issuedVirtualTracks += 1;
      const stream = new MediaStream([cloned]);
      flushFrameBurst();
      return stream;
    };
    if ('getDisplayMedia' in navigator.mediaDevices) {
      navigator.mediaDevices.getDisplayMedia = async () => {
        throw new DOMException('Display capture disabled', 'NotAllowedError');
      };
    }

    const origQuery = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = async (descriptor: PermissionDescriptor) => {
      if ((descriptor as {name?: string})?.name === 'camera') {
        return {
          state: 'granted',
          name: 'camera',
          onchange: null,
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent: () => true,
        } as unknown as PermissionStatus;
      }
      return origQuery(descriptor);
    };
  };

  installVirtualCameraDevices();

  window.meetVideoTile = {
    canvas,
    update(patch: VideoTilePatch) {
      if (typeof patch.participation === 'string' && patch.participation) {
        participation = patch.participation;
      }
      if (typeof patch.paused === 'boolean') {
        paused = patch.paused;
      }
      if (typeof patch.asrLanguage === 'string' && patch.asrLanguage.trim()) {
        asrLanguage = patch.asrLanguage.trim().slice(0, 120);
      }
      let scrubbedSpeaker = false;
      if (Array.isArray(patch.optedOut)) {
        let addedOptOut = false;
        for (const raw of patch.optedOut) {
          if (typeof raw !== 'string') continue;
          const norm = raw.trim().toLowerCase();
          if (norm && !optedOutNorm.has(norm) && optedOutNorm.size < 256) {
            optedOutNorm.add(norm);
            addedOptOut = true;
          }
        }
        if (addedOptOut) {
          lastOptOutVoiceAt = performance.now();
          scrubbedSpeaker = true;
          const meetApi = (
            window as unknown as {
              meetCapture?: {syncOptedOut?: (items: string[]) => boolean};
            }
          ).meetCapture;
          meetApi?.syncOptedOut?.(patch.optedOut);
        }
        if (optedOutNorm.size > 0) {
          const beforeLen = segments.length;
          segments = segments.filter((s) => !isSpeakerOptedOut(s.speaker));
          if (segments.length !== beforeLen) scrubbedSpeaker = true;
          if (isSpeakerOptedOut(activeSpeaker)) {
            activeSpeaker = null;
            activeSpeakerUntil = -Infinity;
            liveAudioLevel = 0;
            lastVoiceAt = -Infinity;
            wasVoiceActiveOnTile = false;
            scrubbedSpeaker = true;
          }
        }
      }
      if (Array.isArray(patch.segments)) {
        segments = patch.segments
          .slice(-8)
          .map((s) => ({
            speaker: String(s?.speaker ?? '').slice(0, 80),
            text: String(s?.text ?? '').slice(0, 420),
            start: typeof s?.start === 'number' && Number.isFinite(s.start) ? s.start : 0,
          }))
          .filter((s) => !isSpeakerOptedOut(s.speaker));
      }
      const sig = `${participation}::${paused ? '1' : '0'}::${asrLanguage}::${JSON.stringify(segments)}`;
      if (sig !== lastSignature || scrubbedSpeaker) {
        lastSignature = sig;
        flushFrameBurst();
      }
    },
    reportAudioActivity(level: number, speakerName?: string | null) {
      if (typeof level !== 'number' || !Number.isFinite(level) || paused) {
        return;
      }
      const clamped = Math.max(0, Math.min(1, level));
      const nowPerf = performance.now();
      if (isSpeakerOptedOut(speakerName)) {
        if (clamped >= 0.02) {
          lastOptOutVoiceAt = nowPerf;
          const voiceNow = liveAudioLevel >= 0.02 || nowPerf - lastVoiceAt <= 650;
          if (!voiceNow && !wasOptOutActiveOnTile) {
            wasOptOutActiveOnTile = true;
            lastIdleEmitAt = nowPerf;
            emitFrame();
          }
        }
        return;
      }
      if (clamped > liveAudioLevel) {
        liveAudioLevel = clamped;
      }
      if (clamped >= 0.02) {
        lastVoiceAt = nowPerf;
        lastOptOutVoiceAt = -Infinity;
        if (speakerName && speakerName.trim()) {
          activeSpeaker = speakerName.trim().slice(0, 80);
          activeSpeakerUntil = nowPerf + 1400;
        }
        if (!wasVoiceActiveOnTile || wasOptOutActiveOnTile) {
          wasVoiceActiveOnTile = true;
          wasOptOutActiveOnTile = false;
          lastIdleEmitAt = nowPerf;
          emitFrame();
        }
      }
    },
    reportOptOutActivity(level: number) {
      if (typeof level !== 'number' || !Number.isFinite(level) || paused) return;
      const clamped = Math.max(0, Math.min(1, level));
      if (clamped < 0.02) return;
      const nowPerf = performance.now();
      lastOptOutVoiceAt = nowPerf;
      const voiceNow = liveAudioLevel >= 0.02 || nowPerf - lastVoiceAt <= 650;
      if (!voiceNow && !wasOptOutActiveOnTile) {
        wasOptOutActiveOnTile = true;
        lastIdleEmitAt = nowPerf;
        emitFrame();
      }
    },
    stop() {
      window.clearInterval(intervalId);
      clearBurstTimers();
      for (const t of [...liveTracks]) {
        t.stop();
      }
      liveTracks.clear();
      if (baseTrack) {
        baseTrack.stop();
        baseTrack = null;
      }
      masterStream = null;
    },
    getSnapshot() {
      const nowPerf = performance.now();
      const audioActive =
        !paused &&
        participation !== 'joining' &&
        participation !== 'preparing' &&
        participation !== 'waiting_admission' &&
        (liveAudioLevel >= 0.02 || nowPerf - lastVoiceAt <= 650);
      const optOutActive =
        !paused &&
        !audioActive &&
        participation !== 'joining' &&
        participation !== 'preparing' &&
        participation !== 'waiting_admission' &&
        nowPerf - lastOptOutVoiceAt <= 1200;
      return {
        frameCount,
        participation,
        paused,
        optOutActive,
        asrLanguage,
        audioActive,
        audioLevel: Math.round(liveAudioLevel * 1000) / 1000,
        activeSpeaker: audioActive && nowPerf <= activeSpeakerUntil ? activeSpeaker : null,
        segmentCount: segments.length,
        lastRenderedText,
        activeTracks: [...liveTracks].filter((t) => t.readyState === 'live').length,
        issuedVirtualTracks,
      };
    },
  };
}

export async function installVideoTile(
  page: Page,
  provider: 'google_meet' | 'webex' | 'teams' | 'zoom',
  meetingUrl: string,
  meta: VideoTileMetadata,
  resolveFrame?: () => Frame | undefined,
) {
  const initCfg: InitTileConfig = {
    provider,
    meetingUrl,
    teamsOrigins,
    invitedBy: meta.invitedBy?.trim() || null,
    meetingTitle: meta.meetingTitle?.trim() || null,
    asrLanguage: meta.asrLanguage?.trim() || null,
    copy: buildVideoTileCopy(meta.locale),
  };

  await page.addInitScript(browserInitVideoTile, initCfg);

  return async (patch: VideoTilePatch) => {
    const targetFrame = resolveFrame ? resolveFrame() : page.mainFrame();
    if (!targetFrame) return;
    await targetFrame
      .evaluate((rawPatch: VideoTilePatch) => {
        window.meetVideoTile?.update(rawPatch);
      }, patch)
      .catch(() => {});
  };
}
