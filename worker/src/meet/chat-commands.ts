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
    /^(?:[#\/!](?:pause|pausieren|off[-_\s]*the[-_\s]*record|otr)|off\s+the\s+record)(?:[\s.!?,;:]+(?:bitte|please|jetzt|now))?$/i.test(
      core,
    ) ||
    (norm.hasMention && /^(?:pause|pausieren)(?:[\s.!?,;:]+(?:bitte|please|jetzt|now))?$/i.test(core))
  ) {
    return 'pause';
  }
  if (
    /^(?:[#\/!](?:resume|weiter|continue|fortsetzen|on[-_\s]*the[-_\s]*record)|back\s+on\s+(?:the\s+)?record)(?:[\s.!?,;:]+(?:bitte|please|jetzt|now))?$/i.test(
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
