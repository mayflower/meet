import {
  getCurrentLang,
  localizeFailureReasonsMap,
  translateStatic,
  type UiLang,
} from './i18n';
import type { InstanceInfo, Provider } from './types';

export type UiNavView =
  | 'meetings'
  | 'calendar'
  | 'glossary'
  | 'templates'
  | 'mcp'
  | 'system';

export function readNavStateFromHash(): {
  view: UiNavView;
  recordingId: string | null;
  keyframeId: string | null;
  timestampSeconds: number | null;
} {
  if (typeof window === 'undefined') {
    return {
      view: 'meetings',
      recordingId: null,
      keyframeId: null,
      timestampSeconds: null,
    };
  }
  const raw = window.location.hash.replace(/^#/, '');
  if (!raw || raw.includes('token=')) {
    return {
      view: 'meetings',
      recordingId: null,
      keyframeId: null,
      timestampSeconds: null,
    };
  }
  const params = new URLSearchParams(raw);
  const rawView = params.get('view');
  const id = params.get('id') || params.get('recording');
  const kf = params.get('keyframe');
  const rawT = params.get('t');
  const numT =
    rawT !== null && rawT.trim() !== '' ? Number(rawT.trim()) : Number.NaN;
  const timestampSeconds =
    Number.isFinite(numT) && numT >= 0 ? numT : null;
  const view: UiNavView =
    rawView === 'calendar' ||
    rawView === 'glossary' ||
    rawView === 'templates' ||
    rawView === 'mcp' ||
    rawView === 'system'
      ? rawView
      : 'meetings';
  return {
    view,
    recordingId: id && id.trim() ? id.trim() : null,
    keyframeId: kf && kf.trim() ? kf.trim() : null,
    timestampSeconds,
  };
}

export function writeNavStateToHash(
  view: UiNavView,
  recordingId: string | null
): void {
  if (typeof window === 'undefined') return;
  const current = readNavStateFromHash();
  if (current.view === view && current.recordingId === recordingId) {
    return;
  }
  const params = new URLSearchParams();
  if (view !== 'meetings' || recordingId) {
    params.set('view', view);
  }
  if (recordingId) {
    params.set('id', recordingId);
  }
  const nextHash = params.toString();
  const nextUrl =
    window.location.pathname +
    window.location.search +
    (nextHash ? `#${nextHash}` : '');
  window.history.pushState({ view, recordingId }, '', nextUrl);
}

export function getFailureReasons(lang?: UiLang): Record<string, string> {
  return localizeFailureReasonsMap(
    lang ?? getCurrentLang(),
    window.__WORTLAUT_BOOT__?.failureReasons
  );
}

export function getInstanceInfo(): InstanceInfo {
  return (
    window.__WORTLAUT_BOOT__?.instance || {
      assistantName: 'wortlaut',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: true,
        webex: true,
        zoom: true,
      },
      mail: {
        imapEnabled: false,
        smtpEnabled: false,
        senderAuth: 'gateway',
        allowedDomains: [],
      },
      limits: {
        maxActiveMeetings: 15,
        lobbyTimeoutSeconds: 600,
        emptyRoomTimeoutSeconds: 300,
      },
      retention: {
        audioHours: 24,
        transcriptDays: 30,
      },
      enable_keyframes: true,
    }
  );
}

export const PARTICIPATION_LABELS: Record<string, string> = {
  scheduled: 'Geplant',
  starting: 'Assistent startet',
  preparing: 'Assistent startet',
  joining: 'Tritt Meeting bei…',
  waiting_admission: 'Im Warteraum',
  capturing: 'Zeichnet auf',
  ended: 'Beendet',
  unknown: 'Unbekannt',
};

export const PROCESSING_LABELS: Record<string, string> = {
  pending: 'Wartet auf Verarbeitung',
  processing: 'Spracherkennung läuft…',
  completed: 'Abgeschlossen',
  failed: 'Verarbeitungsfehler',
};

export const DELIVERY_STATUS_LABELS: Record<string, string> = {
  not_configured: 'Nicht konfiguriert',
  pending: 'Ausstehend',
  sending: 'Wird gesendet…',
  delivered: 'Zugestellt',
  sent: 'Zugestellt',
  partial: 'Teilweise zugestellt',
  suppressed: 'Unterdrückt (kein Versand)',
  skipped: 'Übersprungen (kein Empfänger)',
  failed: 'Zustellung fehlgeschlagen',
  delivery_unknown: 'Status unklar (SMTP-Timeout)',
};

export const DELIVERY_SUPPRESSION_REASON_LABELS: Record<string, string> = {
  pre_migration_cutoff: 'Vor Umstellung abgeschlossen',
  delivery_window_expired: 'Zustellfenster (>24 h) abgelaufen',
  processing_failed: 'Verarbeitung fehlgeschlagen',
  cancelled: 'Abgebrochen (ohne Transkript)',
  failed_join: 'Beitritt fehlgeschlagen',
  empty_transcript: 'Leeres Transkript',
  no_recipients: 'Keine zustellbaren Empfänger',
};

export const ATTRIBUTION_STATUS_LABELS: Record<string, string> = {
  bound: 'Teilnehmersitzung bestätigt',
  unbound: 'Ohne bestätigte Sitzungs-ID',
  ambiguous: 'Mehrdeutige Spurbindung',
  unknown: 'Zuordnung offen',
};

export const KEYFRAME_CAPABILITY_LABELS: Record<string, string> = {
  active: 'Aktiv (Bildschirmfreigabe erkannt)',
  unverified: 'Bereit (keine verifizierte Freigabe)',
  disabled: 'Deaktiviert',
  unsupported: 'Nicht unterstützt (SDK-Modus)',
};

export const PROVIDER_LABELS: Record<Provider, string> = {
  google_meet: 'Google Meet',
  teams: 'Microsoft Teams',
  webex: 'Webex',
  zoom: 'Zoom',
};

export function validateMeetingUrlClient(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return translateStatic(
      'Bitte einen Konferenz-Link eingeben.',
      'Please enter a meeting link.'
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return translateStatic(
      'Bitte eine vollständige URL mit https:// eingeben (z. B. https://meet.google.com/…).',
      'Please enter a complete URL starting with https:// (e.g. https://meet.google.com/…).'
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return translateStatic(
      'Es werden nur Konferenz-Links mit https:// oder http:// unterstützt.',
      'Only http:// and https:// meeting links are supported.'
    );
  }
  return null;
}

export function detectProviderFromUrl(url: string): Provider | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (host === 'meet.google.com' && path.length > 1) return 'google_meet';
  if (host === 'teams.microsoft.com' || host === 'teams.live.com') {
    return 'teams';
  }
  if (host === 'webex.com' || host.endsWith('.webex.com')) return 'webex';
  if (
    (host === 'zoom.us' || host.endsWith('.zoom.us')) &&
    (path.startsWith('/j/') || path.startsWith('/wc/'))
  ) {
    return 'zoom';
  }
  return null;
}
