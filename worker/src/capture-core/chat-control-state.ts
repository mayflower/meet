export const HOST_SUFFIX_RE =
  /\s*\((?:Host|Co-host|Gastgeber|Co-Gastgeber|Organizer|Organisator)\)\s*$/i;

const NOTETAKER_BOT_RE =
  /\b(fireflies(\.ai)?|otter(\.ai)?|read\.ai|fathom|tl;dv|tldv|meetgeek|fellow(\.app)?|avoma|sembly|supernormal|grain|krisp|tactiq|airgram|notta|nyota|circleback|sonnet|bluedot|granola|notetaker|note[\s-]*taker|meeting[\s-]*bot|ai[\s-]*notetaker|ai[\s-]*assistant)\b/i;

const SELF_OR_UI_TEXT_RE = /^(?:(?:maistack\s+)?meet(?:\s*\([^)]*\))?|you|sie|ich)$/i;

export const UI_CHROME_TEXT_RE =
  /(vollständigen videofeed|full video|bildausschnitt|reframing)/i;

const BOT_INTRO_OR_URL_RE =
  /https?:\/\/|Protokoll:|Transcript:|Datenschutz-Info:|Privacy Notice:|Schreib(?:e|en Sie) einfach|simply type "no"/i;

const CHAT_OPT_OUT_EXACT_RE =
  /^[/!]?(?:opt[\s_-]*out|no|nein|stop|stopp|widerspruch|keine\s+(?:aufnahme|aufzeichnung|protokollierung|transkription)|nicht\s+(?:aufnehmen|aufzeichnen|protokollieren|transkribieren)|do\s+not\s+(?:record|transcribe)|don['’]?t\s+(?:record|transcribe))(?:[\s.!?,;:]+(?:bitte|please|danke|thanks|thank\s+you))?$/i;

const CHAT_OPT_OUT_PHRASE_RE =
  /\b(?:[/!]?opt[\s_-]*out|ich\s+widerspreche|keine\s+(?:aufnahme|aufzeichnung|protokollierung|transkription)|nicht\s+(?:aufnehmen|aufzeichnen|protokollieren|transkribieren)|do\s+not\s+(?:record|transcribe)|don['’]?t\s+(?:record|transcribe))\b/i;

export type PauseWindowState = {
  started_at: string;
  ended_at: string | null;
  by?: string | null;
};

export type OptedOutWindowState = {
  started_at: string;
  ended_at: string | null;
};

export type RosterIdentityLookup = {
  isSelfOrIgnoredId: (id: string) => boolean;
  lookupName: (id: string) => string | null;
  iterIdentityPairs: () => Iterable<[string, string | null]>;
};

export type ResolvedChatSender = {
  rejected: boolean;
  cleanId: string;
  cleanName: string;
  authorName: string | null;
};

function normalizeChatCommandInput(
  rawText: unknown,
  maxLen: number,
): {hasMention: boolean; stripped: string} | null {
  if (typeof rawText !== 'string') return null;
  const cleaned = rawText.trim().replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length > maxLen || BOT_INTRO_OR_URL_RE.test(cleaned)) return null;
  // Explicit bot mention only: avoid false positives on English verb phrases like
  // "meet tomorrow" or "meet no resistance".
  const hasMention =
    /^[@#](?:maistack\s+)?meet\b/i.test(cleaned) ||
    /^(?:maistack\s+)?meet(?:\s*\([^)]*\))?\s*[:,;-]\s*/i.test(cleaned) ||
    /^(?:maistack\s+)?meet\s+(?:pause|pausieren|resume|weiter|continue|fortsetzen|no|nein|stop|stopp|opt[\s_-]*out)\b/i.test(
      cleaned,
    );
  const stripped = hasMention
    ? cleaned.replace(/^[@#]?(?:maistack\s+)?meet(?:\s*\([^)]*\))?[\s,:;-]*/i, '').trim()
    : cleaned;
  return stripped ? {hasMention, stripped} : null;
}

export function isChatOptOutMessage(rawText: unknown, allowBareShortTokens = true): boolean {
  const norm = normalizeChatCommandInput(rawText, 240);
  if (!norm) return false;
  const core = norm.stripped
    .replace(/^[.!?,;:"'„“”‚‘’()[\]\s-]+|[.!?,;:"'„“”‚‘’()[\]\s-]+$/g, '')
    .trim();
  if (!core) return false;
  if (!allowBareShortTokens && !norm.hasMention && /^(?:no|stop)$/i.test(core)) {
    return false;
  }
  if (CHAT_OPT_OUT_EXACT_RE.test(core)) return true;
  return core.length <= 140 && CHAT_OPT_OUT_PHRASE_RE.test(core);
}

export function parseChatPauseCommand(rawText: unknown): 'pause' | 'resume' | null {
  const norm = normalizeChatCommandInput(rawText, 160);
  if (!norm) return null;
  const core = norm.stripped
    .replace(/^[.,;:"'„“”‚‘’()[\]\s]+|[.!?,;:"'„“”‚‘’()[\]\s]+$/g, '')
    .trim();
  if (!core) return null;
  if (
    /^(?:[#/!](?:pause|pausieren|off[-_\s]*the[-_\s]*record|otr)|off\s+the\s+record)(?:[\s.!?,;:]+(?:bitte|please|jetzt|now))?$/i.test(
      core,
    ) ||
    (norm.hasMention && /^(?:pause|pausieren)(?:[\s.!?,;:]+(?:bitte|please|jetzt|now))?$/i.test(core))
  ) {
    return 'pause';
  }
  if (
    /^(?:[#/!](?:resume|weiter|continue|fortsetzen|on[-_\s]*the[-_\s]*record)|back\s+on\s+(?:the\s+)?record)(?:[\s.!?,;:]+(?:bitte|please|jetzt|now))?$/i.test(
      core,
    ) ||
    (norm.hasMention &&
      /^(?:resume|weiter|continue|fortsetzen)(?:[\s.!?,;:]+(?:bitte|please|jetzt|now))?$/i.test(core))
  ) {
    return 'resume';
  }
  return null;
}

export function isIgnoredParticipantNameForBot(
  name: string | null | undefined,
  botDisplayName?: string | null,
): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  const customBotName = botDisplayName?.trim().toLowerCase();
  if (customBotName && trimmed.toLowerCase() === customBotName) return true;
  return (
    NOTETAKER_BOT_RE.test(trimmed) ||
    SELF_OR_UI_TEXT_RE.test(trimmed) ||
    UI_CHROME_TEXT_RE.test(trimmed)
  );
}

export function validCsi(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

export function decodeZoomDisplayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 400) return null;
  try {
    const b64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, '=');
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const decoded = new TextDecoder('utf-8', {fatal: false}).decode(bytes).trim();
    if (!decoded || decoded.length > 200) return null;
    for (let i = 0; i < decoded.length; i++) {
      if (decoded.charCodeAt(i) < 0x20) return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function extractZoomAudioSsrcFromStreamId(value: string): number | null {
  const m = /^(\d+)\+CS\+/.exec(value);
  if (!m) return null;
  const parsed = Number(m[1]);
  return validCsi(parsed) ? parsed : null;
}

/**
 * Stateful in-call control engine for pause/resume windows, speaker opt-out cross-linking,
 * artifact scrubbing, and opted-out speech timeline windows.
 */
export class ChatControlState {
  private readonly botDisplayName: string | null;
  private readonly optedOutParticipants = new Set<string>();
  private readonly pauseWindows: PauseWindowState[] = [];
  private readonly optedOutWindows: OptedOutWindowState[] = [];
  private capturePaused = false;
  private lastOptOutSpeechPerf = -Infinity;
  private lastOptOutSpeechIso: string | null = null;

  constructor(botDisplayName?: string | null) {
    this.botDisplayName = botDisplayName ?? null;
  }

  get paused(): boolean {
    return this.capturePaused;
  }

  get optedOutCount(): number {
    return this.optedOutParticipants.size;
  }

  getOptedOutList(limit = 64): string[] {
    return [...this.optedOutParticipants].slice(0, limit);
  }

  isIgnoredName(name: string | null | undefined): boolean {
    return isIgnoredParticipantNameForBot(name, this.botDisplayName);
  }

  resolveSender(
    senderId: string | null | undefined,
    senderName: string | null | undefined,
    roster: RosterIdentityLookup,
  ): ResolvedChatSender {
    const cleanId = typeof senderId === 'string' ? senderId.trim() : '';
    const cleanName = typeof senderName === 'string' ? senderName.replace(HOST_SUFFIX_RE, '').trim() : '';
    if ((cleanName && this.isIgnoredName(cleanName)) || (cleanId && roster.isSelfOrIgnoredId(cleanId))) {
      return {rejected: true, cleanId, cleanName, authorName: null};
    }
    const resolvedName = cleanName || (cleanId ? (roster.lookupName(cleanId) ?? '') : '');
    if (resolvedName && this.isIgnoredName(resolvedName)) {
      return {rejected: true, cleanId, cleanName, authorName: null};
    }
    return {
      rejected: false,
      cleanId,
      cleanName,
      authorName: resolvedName ? resolvedName.slice(0, 120) : null,
    };
  }

  applyPauseState(
    nextPaused: boolean,
    senderId: string | null | undefined,
    senderName: string | null | undefined,
    nowIso: string,
    roster: RosterIdentityLookup,
  ): boolean {
    const sender = this.resolveSender(senderId, senderName, roster);
    if (sender.rejected || nextPaused === this.capturePaused) return false;
    this.capturePaused = nextPaused;
    if (nextPaused) {
      if (this.pauseWindows.length < 64) {
        this.pauseWindows.push({
          started_at: nowIso,
          ended_at: null,
          ...(sender.authorName ? {by: sender.authorName} : {}),
        });
      }
    } else {
      for (let i = this.pauseWindows.length - 1; i >= 0; i--) {
        if (this.pauseWindows[i].ended_at === null) {
          this.pauseWindows[i].ended_at = nowIso;
          break;
        }
      }
    }
    return true;
  }

  purgeOptedOutChatArtifacts(roster: RosterIdentityLookup): boolean {
    if (!this.optedOutParticipants.size) return false;
    let scrubbed = false;
    for (const w of this.pauseWindows) {
      if (w.by && this.isParticipantOptedOut(null, w.by, roster)) {
        delete w.by;
        scrubbed = true;
      }
    }
    return scrubbed;
  }

  syncOptOutCrossLinks(roster: RosterIdentityLookup): boolean {
    if (!this.optedOutParticipants.size) return false;
    let added = false;
    const lowerSet = new Set<string>();
    for (const item of this.optedOutParticipants) lowerSet.add(item.trim().toLowerCase());
    for (const [pid, pName] of roster.iterIdentityPairs()) {
      const pidLow = pid.trim().toLowerCase();
      const nameLow = pName?.trim().toLowerCase() ?? '';
      if (lowerSet.has(pidLow) || (nameLow && lowerSet.has(nameLow))) {
        if (!this.optedOutParticipants.has(pid) && this.optedOutParticipants.size < 256) {
          this.optedOutParticipants.add(pid);
          lowerSet.add(pidLow);
          added = true;
        }
        if (pName && !this.optedOutParticipants.has(pName) && this.optedOutParticipants.size < 256) {
          this.optedOutParticipants.add(pName);
          lowerSet.add(nameLow);
          added = true;
        }
      }
    }
    if (this.purgeOptedOutChatArtifacts(roster)) added = true;
    return added;
  }

  recordOptOutAuthor(
    senderId: string | null | undefined,
    senderName: string | null | undefined,
    roster: RosterIdentityLookup,
  ): boolean {
    const sender = this.resolveSender(senderId, senderName, roster);
    if (sender.rejected) return false;
    let added = false;
    if (
      sender.cleanId &&
      sender.cleanId.length <= 200 &&
      !this.optedOutParticipants.has(sender.cleanId) &&
      this.optedOutParticipants.size < 256
    ) {
      this.optedOutParticipants.add(sender.cleanId);
      added = true;
    }
    if (
      sender.cleanName &&
      sender.cleanName.length <= 200 &&
      !this.optedOutParticipants.has(sender.cleanName) &&
      this.optedOutParticipants.size < 256
    ) {
      this.optedOutParticipants.add(sender.cleanName);
      added = true;
    }
    if (this.syncOptOutCrossLinks(roster)) added = true;
    if (this.purgeOptedOutChatArtifacts(roster)) added = true;
    return added;
  }

  syncOptedOut(items: string[], roster: RosterIdentityLookup): boolean {
    if (!Array.isArray(items) || items.length === 0) return false;
    let added = false;
    for (const raw of items) {
      if (typeof raw !== 'string') continue;
      const clean = raw.trim().slice(0, 200);
      if (clean && !this.optedOutParticipants.has(clean) && this.optedOutParticipants.size < 256) {
        this.optedOutParticipants.add(clean);
        added = true;
      }
    }
    if (this.syncOptOutCrossLinks(roster)) added = true;
    if (this.purgeOptedOutChatArtifacts(roster)) added = true;
    return added;
  }

  isParticipantOptedOut(
    participantId: string | null | undefined,
    participantName: string | null | undefined,
    roster: RosterIdentityLookup,
  ): boolean {
    if (!this.optedOutParticipants.size) return false;
    const cleanId = participantId?.trim() ?? '';
    if (cleanId) {
      if (this.optedOutParticipants.has(cleanId)) return true;
      const lowerId = cleanId.toLowerCase();
      for (const item of this.optedOutParticipants) {
        if (item.toLowerCase() === lowerId) return true;
      }
    }
    const effectiveName = participantName?.trim() || (cleanId ? (roster.lookupName(cleanId) ?? '') : '');
    if (effectiveName) {
      const clean = effectiveName.trim();
      if (this.optedOutParticipants.has(clean)) return true;
      const lower = clean.toLowerCase();
      for (const item of this.optedOutParticipants) {
        if (item.toLowerCase() === lower) return true;
      }
    }
    return false;
  }

  sampleOptedOutSpeech(optedOutVoiced: boolean, nowPerf: number, nowIso: string): void {
    const lastWin = this.optedOutWindows[this.optedOutWindows.length - 1];
    if (optedOutVoiced) {
      this.lastOptOutSpeechPerf = nowPerf;
      this.lastOptOutSpeechIso = nowIso;
      if (!lastWin) {
        this.optedOutWindows.push({started_at: nowIso, ended_at: null});
      } else if (lastWin.ended_at !== null) {
        const gapMs = Date.parse(nowIso) - Date.parse(lastWin.ended_at);
        if (Number.isFinite(gapMs) && gapMs >= 0 && gapMs <= 2500) {
          lastWin.ended_at = null;
        } else if (this.optedOutWindows.length < 128) {
          this.optedOutWindows.push({started_at: nowIso, ended_at: null});
        }
      }
    } else if (lastWin && lastWin.ended_at === null && nowPerf - this.lastOptOutSpeechPerf >= 2000) {
      lastWin.ended_at = this.lastOptOutSpeechIso ?? nowIso;
    }
  }

  closeOpenWindows(stopIso: string): void {
    if (this.capturePaused) {
      for (let i = this.pauseWindows.length - 1; i >= 0; i--) {
        if (this.pauseWindows[i].ended_at === null) {
          this.pauseWindows[i].ended_at = stopIso;
          break;
        }
      }
      this.capturePaused = false;
    }
    const openOptOut = this.optedOutWindows[this.optedOutWindows.length - 1];
    if (openOptOut && openOptOut.ended_at === null) {
      openOptOut.ended_at = this.lastOptOutSpeechIso ?? stopIso;
    }
  }

  snapshot(): {
    opted_out?: string[];
    paused?: boolean;
    pause_windows?: PauseWindowState[];
    opted_out_windows?: OptedOutWindowState[];
  } {
    return {
      ...(this.optedOutParticipants.size > 0 ? {opted_out: [...this.optedOutParticipants].slice(0, 64)} : {}),
      ...(this.capturePaused ? {paused: true} : {}),
      ...(this.pauseWindows.length > 0 ? {pause_windows: this.pauseWindows.slice(0, 64).map((w) => ({...w}))} : {}),
      ...(this.optedOutWindows.length > 0
        ? {opted_out_windows: this.optedOutWindows.slice(0, 128).map((w) => ({...w}))}
        : {}),
    };
  }
}
