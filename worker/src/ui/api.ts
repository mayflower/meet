import { getCurrentLang } from './i18n';
import type {
  AuthMode,
  AuthProviderId,
  AuthProviderOption,
  CalendarConnectionInfo,
  CalendarEvent,
  CalendarSyncedEventInfo,
  GlossaryOverview,
  GlossaryScope,
  InstanceInfo,
  McpGrantsResponse,
  PreviousSeriesContextResponse,
  ProtocolAskResponse,
  ProtocolSummary,
  Provider,
  RecordingDetail,
  RecordingKeyframe,
  RecordingSummary,
  SourceSummary,
  SummaryTemplateItem,
  SummaryTemplateListResponse,
  SummaryTemplateSection,
  TranscriptExport,
  TranscriptSegment,
} from './types';

const STORAGE_KEY = 'wortlaut_api_token';
const READER_SESSION_KEY = 'wortlaut_reader_token';
const OIDC_PKCE_STORAGE_KEY = 'wortlaut_oidc_pkce';
const CALENDAR_OAUTH_PKCE_STORAGE_KEY = 'wortlaut_cal_oauth_pkce';
const READER_TOKEN_RE =
  /^wortlaut-read-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.([A-Za-z0-9_-]+)$/;
const USER_TOKEN_RE = /^wortlaut-user-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

function decodeBase64UrlJson(b64url: string): Record<string, unknown> | null {
  try {
    const padded = b64url.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (padded.length % 4)) % 4;
    const raw = atob(padded + '='.repeat(padLen));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      bytes[i] = raw.charCodeAt(i);
    }
    const text = new TextDecoder().decode(bytes);
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

export function normalizeBearerToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  const match = READER_TOKEN_RE.exec(trimmed);
  if (match) {
    return `wortlaut-read-${match[2]}`;
  }
  return trimmed;
}

export function parseTokenAuthMode(rawToken: string): AuthMode {
  const trimmed = rawToken.trim();
  if (!trimmed) {
    return { kind: 'unauthenticated' };
  }
  const match = READER_TOKEN_RE.exec(trimmed);
  if (match) {
    return {
      kind: 'reader',
      token: `wortlaut-read-${match[2]}`,
      recordingId: match[1].toLowerCase(),
    };
  }
  const userMatch = USER_TOKEN_RE.exec(trimmed);
  if (userMatch) {
    const payload = decodeBase64UrlJson(userMatch[1]);
    if (!payload || typeof payload.email !== 'string') {
      return { kind: 'unauthenticated' };
    }
    if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now()) {
      return { kind: 'unauthenticated' };
    }
    return {
      kind: 'operator',
      token: trimmed,
      user: {
        sub: String(payload.sub || payload.email),
        email: payload.email,
        name: String(payload.name || payload.email),
        isAdmin: Boolean(payload.is_admin),
      },
    };
  }
  return { kind: 'operator', token: trimmed };
}

export function getConfiguredAuthProviders(
  instance: InstanceInfo = getInstanceInfo()
): AuthProviderOption[] {
  const oidc = instance.oidc;
  if (!oidc?.enabled) return [];
  if (oidc.providers && oidc.providers.length > 0) {
    return oidc.providers;
  }
  if (oidc.issuer && oidc.clientId) {
    return [
      {
        id: 'oidc',
        label: 'SSO (OIDC)',
        issuer: oidc.issuer,
        authorizationEndpoint: oidc.authorizationEndpoint,
        clientId: oidc.clientId,
      },
    ];
  }
  return [];
}

export async function startOidcLogin(providerId?: AuthProviderId): Promise<void> {
  const providers = getConfiguredAuthProviders();
  let selected: AuthProviderOption | undefined = providerId
    ? providers.find((p) => p.id === providerId)
    : providers[0];
  if (!selected) {
    throw new Error(
      getCurrentLang() === 'en'
        ? 'Sign-in provider is not configured on this instance.'
        : 'Anmeldeanbieter ist auf dieser Instanz nicht konfiguriert.'
    );
  }
  const verifier = randomBase64Url(32);
  const state = randomBase64Url(16);
  const nonce = randomBase64Url(16);
  const redirectUri = `${window.location.origin}/auth/callback`;

  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier)
  );
  const challenge = encodeBase64Url(new Uint8Array(digest));

  let authorizationEndpoint = selected.authorizationEndpoint || '';
  let clientId = selected.clientId;
  let extraParams: Record<string, string> = { ...(selected.extraParams || {}) };
  try {
    const cfgRes = await fetch('/v1/auth/oidc/config', {
      signal: AbortSignal.timeout(4000),
    });
    if (cfgRes.ok) {
      const cfg = (await cfgRes.json()) as {
        authorization_endpoint?: string;
        providers?: Array<{
          id: AuthProviderId;
          authorization_endpoint?: string;
          client_id?: string;
          extra_params?: Record<string, string>;
        }>;
      };
      const remote = cfg.providers?.find((p) => p.id === selected!.id);
      if (remote) {
        if (remote.authorization_endpoint) {
          authorizationEndpoint = remote.authorization_endpoint;
        }
        if (remote.client_id) {
          clientId = remote.client_id;
        }
        if (remote.extra_params) {
          extraParams = { ...extraParams, ...remote.extra_params };
        }
      } else if (selected.id === 'oidc' && cfg.authorization_endpoint) {
        authorizationEndpoint = cfg.authorization_endpoint;
      }
    }
  } catch {
    // Fall back to boot-configured or default authorization endpoint
  }

  sessionStorage.setItem(
    OIDC_PKCE_STORAGE_KEY,
    JSON.stringify({
      provider: selected.id,
      verifier,
      state,
      nonce,
      redirectUri,
    })
  );

  const authUrl = new URL(
    authorizationEndpoint || `${selected.issuer.replace(/\/$/, '')}/auth`
  );
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'openid profile email');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  for (const [key, val] of Object.entries(extraParams)) {
    if (val) authUrl.searchParams.set(key, val);
  }
  window.location.assign(authUrl.toString());
}

export async function startCalendarOAuthConnect(
  provider: 'google' | 'microsoft',
  returnRecordingId?: string
): Promise<void> {
  const instance = getInstanceInfo();
  const calOAuth = instance.calendarOAuth;
  const verifier = randomBase64Url(32);
  const state = randomBase64Url(16);
  const redirectUri = `${window.location.origin}/auth/callback`;

  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier)
  );
  const challenge = encodeBase64Url(new Uint8Array(digest));

  sessionStorage.setItem(
    CALENDAR_OAUTH_PKCE_STORAGE_KEY,
    JSON.stringify({ provider, verifier, state, redirectUri, returnRecordingId })
  );

  if (provider === 'google') {
    if (!calOAuth?.googleEnabled || !calOAuth.googleClientId) {
      throw new Error(
        getCurrentLang() === 'en'
          ? 'Google Calendar OAuth is not configured with a client ID on this instance.'
          : 'Google-Calendar-OAuth ist auf dieser Instanz noch nicht mit einer Client-ID konfiguriert.'
      );
    }
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', calOAuth.googleClientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set(
      'scope',
      'openid email https://www.googleapis.com/auth/calendar.events'
    );
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    window.location.assign(authUrl.toString());
    return;
  }

  if (!calOAuth?.microsoftEnabled || !calOAuth.microsoftClientId) {
    throw new Error(
      getCurrentLang() === 'en'
        ? 'Microsoft 365 Calendar OAuth is not configured with a client ID on this instance.'
        : 'Microsoft-365-Kalender-OAuth ist auf dieser Instanz noch nicht mit einer Client-ID konfiguriert.'
    );
  }
  const tenant = calOAuth.microsoftTenantId || 'common';
  const authUrl = new URL(
    `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`
  );
  authUrl.searchParams.set('client_id', calOAuth.microsoftClientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set(
    'scope',
    'openid email offline_access Calendars.ReadWrite'
  );
  authUrl.searchParams.set('prompt', 'select_account');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  window.location.assign(authUrl.toString());
}

export async function completeOidcCallbackIfPresent(): Promise<{
  token?: string;
  calendarConnected?: CalendarConnectionInfo;
  returnRecordingId?: string;
  error?: string;
} | null> {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const state = params.get('state');
  const errParam = params.get('error');
  const errDesc = params.get('error_description');

  if (!code && !errParam && !window.location.pathname.startsWith('/auth/callback')) {
    return null;
  }

  const rawCalStored = sessionStorage.getItem(CALENDAR_OAUTH_PKCE_STORAGE_KEY);
  if (rawCalStored) {
    sessionStorage.removeItem(CALENDAR_OAUTH_PKCE_STORAGE_KEY);
    const clearToTarget = (recId?: string) => {
      if (recId) {
        window.history.replaceState(
          null,
          '',
          `/ui#view=meetings&id=${encodeURIComponent(recId)}`
        );
      } else {
        window.history.replaceState(null, '', '/ui#view=calendar');
      }
    };
    let calStored: {
      provider: 'google' | 'microsoft';
      verifier: string;
      state: string;
      redirectUri: string;
      returnRecordingId?: string;
    };
    try {
      calStored = JSON.parse(rawCalStored);
    } catch {
      clearToTarget();
      return { error: 'Ungültiger lokaler Kalender-OAuth-PKCE-Status.' };
    }
    if (errParam) {
      clearToTarget(calStored.returnRecordingId);
      return {
        error: `Kalender-Verknüpfung fehlgeschlagen: ${errDesc || errParam}`,
      };
    }
    if (!code) {
      clearToTarget(calStored.returnRecordingId);
      return null;
    }
    if (!state || state !== calStored.state) {
      clearToTarget(calStored.returnRecordingId);
      return { error: 'Ungültiger Kalender-OAuth-State-Parameter.' };
    }
    const activeToken = getSavedAccountToken() || loadInitialToken();
    try {
      const res = await apiRequest<{
        connection: CalendarConnectionInfo;
        synced_events: CalendarSyncedEventInfo[];
      }>('/v1/calendar/oauth/exchange', activeToken, {
        method: 'POST',
        body: JSON.stringify({
          provider: calStored.provider,
          code,
          code_verifier: calStored.verifier,
          redirect_uri: calStored.redirectUri,
        }),
      });
      clearToTarget(calStored.returnRecordingId);
      return {
        calendarConnected: res.connection,
        returnRecordingId: calStored.returnRecordingId,
      };
    } catch (err) {
      clearToTarget(calStored.returnRecordingId);
      return {
        error:
          err instanceof Error
            ? `Kalender-Verknüpfung fehlgeschlagen: ${err.message}`
            : 'Kalender-Verknüpfung fehlgeschlagen.',
      };
    }
  }

  const clearCallbackUrl = () => {
    window.history.replaceState(null, '', '/ui');
  };

  const isEn = getCurrentLang() === 'en';

  if (errParam) {
    sessionStorage.removeItem(OIDC_PKCE_STORAGE_KEY);
    clearCallbackUrl();
    return {
      error: isEn
        ? `Sign-in failed: ${errDesc || errParam}`
        : `Anmeldung fehlgeschlagen: ${errDesc || errParam}`,
    };
  }

  if (!code) {
    clearCallbackUrl();
    return null;
  }

  const rawStored = sessionStorage.getItem(OIDC_PKCE_STORAGE_KEY);
  sessionStorage.removeItem(OIDC_PKCE_STORAGE_KEY);
  if (!rawStored) {
    clearCallbackUrl();
    return {
      error: isEn
        ? 'Sign-in session expired (missing PKCE state). Please try again.'
        : 'Anmeldesitzung abgelaufen (PKCE-Status fehlt). Bitte erneut anmelden.',
    };
  }

  let stored: {
    provider?: AuthProviderId;
    verifier: string;
    state: string;
    nonce?: string;
    redirectUri: string;
  };
  try {
    stored = JSON.parse(rawStored);
  } catch {
    clearCallbackUrl();
    return {
      error: isEn
        ? 'Invalid local PKCE state.'
        : 'Ungültiger lokaler PKCE-Status.',
    };
  }

  if (!state || state !== stored.state) {
    clearCallbackUrl();
    return {
      error: isEn
        ? 'Invalid OAuth state parameter.'
        : 'Ungültiger OAuth-State-Parameter.',
    };
  }

  try {
    const prevReader = sessionStorage.getItem(READER_SESSION_KEY) || '';
    const res = await apiRequest<{
      token: string;
      user: { sub: string; email: string; name: string; is_admin: boolean };
    }>('/v1/auth/oidc/exchange', '', {
      method: 'POST',
      body: JSON.stringify({
        provider: stored.provider || 'oidc',
        code,
        code_verifier: stored.verifier,
        redirect_uri: stored.redirectUri,
        nonce: stored.nonce || null,
      }),
    });
    const readerMatch = READER_TOKEN_RE.exec(prevReader.trim());
    if (readerMatch) {
      await claimRecordingAccess(
        res.token,
        readerMatch[1].toLowerCase(),
        `wortlaut-read-${readerMatch[2]}`
      ).catch(() => {});
    }
    saveTokenToStorage(res.token);
    clearCallbackUrl();
    if (readerMatch) {
      window.history.replaceState(
        null,
        '',
        `/ui#view=meetings&id=${encodeURIComponent(readerMatch[1].toLowerCase())}`
      );
    }
    return { token: res.token };
  } catch (err) {
    clearCallbackUrl();
    return {
      error:
        err instanceof Error
          ? isEn
            ? `Sign-in failed: ${err.message}`
            : `Anmeldung fehlgeschlagen: ${err.message}`
          : isEn
            ? 'Sign-in failed.'
            : 'Anmeldung fehlgeschlagen.',
    };
  }
}

export function loadInitialToken(): string {
  if (typeof window === 'undefined') return '';
  const hash = window.location.hash.replace(/^#/, '');
  if (hash) {
    const params = new URLSearchParams(hash);
    const hashToken = params.get('token');
    if (hashToken && hashToken.trim()) {
      const clean = hashToken.trim();
      if (READER_TOKEN_RE.test(clean)) {
        // Keep shared reader links in sessionStorage so an existing SSO / operator
        // login in localStorage is never overwritten.
        sessionStorage.setItem(READER_SESSION_KEY, clean);
      } else {
        sessionStorage.removeItem(READER_SESSION_KEY);
        localStorage.setItem(STORAGE_KEY, clean);
      }
      params.delete('token');
      const remaining = params.toString();
      window.history.replaceState(
        null,
        '',
        window.location.pathname + window.location.search + (remaining ? '#' + remaining : '')
      );
      return clean;
    }
  }
  const activeReader = sessionStorage.getItem(READER_SESSION_KEY);
  if (activeReader && READER_TOKEN_RE.test(activeReader.trim())) {
    return activeReader.trim();
  }
  return localStorage.getItem(STORAGE_KEY) || '';
}

export function saveTokenToStorage(token: string): void {
  const clean = token.trim();
  if (!clean) {
    sessionStorage.removeItem(READER_SESSION_KEY);
    localStorage.removeItem(STORAGE_KEY);
    return;
  }
  if (READER_TOKEN_RE.test(clean)) {
    sessionStorage.setItem(READER_SESSION_KEY, clean);
  } else {
    sessionStorage.removeItem(READER_SESSION_KEY);
    localStorage.setItem(STORAGE_KEY, clean);
  }
}

export function getSavedAccountToken(): string {
  if (typeof window === 'undefined') return '';
  const saved = (localStorage.getItem(STORAGE_KEY) || '').trim();
  if (!saved || READER_TOKEN_RE.test(saved)) return '';
  const mode = parseTokenAuthMode(saved);
  return mode.kind === 'operator' ? saved : '';
}

export function exitReaderModeToAccount(): string {
  if (typeof window === 'undefined') return '';
  sessionStorage.removeItem(READER_SESSION_KEY);
  return getSavedAccountToken();
}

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

export function getFailureReasons(): Record<string, string> {
  return window.__WORTLAUT_BOOT__?.failureReasons || {};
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
  starting: 'Worker startet',
  preparing: 'Worker startet',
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

const DEFAULT_FETCH_TIMEOUT_MS = 25000;

function withDefaultTimeout(
  options: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS
): RequestInit {
  if (options.signal || typeof AbortSignal.timeout !== 'function') {
    return options;
  }
  return { ...options, signal: AbortSignal.timeout(timeoutMs) };
}

function withCombinedTimeout(
  options: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS
): { init: RequestInit; cleanup: () => void } {
  const noop = () => {};
  const callerSignal = options.signal;
  if (!callerSignal) {
    return { init: withDefaultTimeout(options, timeoutMs), cleanup: noop };
  }
  const anyFn = (
    AbortSignal as typeof AbortSignal & {
      any?: (signals: AbortSignal[]) => AbortSignal;
    }
  ).any;
  if (typeof anyFn === 'function' && typeof AbortSignal.timeout === 'function') {
    return {
      init: {
        ...options,
        signal: anyFn([callerSignal, AbortSignal.timeout(timeoutMs)]),
      },
      cleanup: noop,
    };
  }
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal.reason);
  if (callerSignal.aborted) {
    controller.abort(callerSignal.reason);
    return { init: { ...options, signal: controller.signal }, cleanup: noop };
  }
  callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  const timer = globalThis.setTimeout(() => {
    const err = new Error('Request timed out');
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);
  return {
    init: { ...options, signal: controller.signal },
    cleanup: () => {
      globalThis.clearTimeout(timer);
      callerSignal.removeEventListener('abort', onCallerAbort);
    },
  };
}

export function normalizeFetchError(err: unknown): Error {
  if (err instanceof ApiError) return err;
  const en = getCurrentLang() === 'en';
  if (err && typeof err === 'object' && 'name' in err) {
    const name = String((err as { name?: unknown }).name);
    if (name === 'TimeoutError' || name === 'AbortError') {
      return new ApiError(
        408,
        en
          ? 'The server did not respond in time. Please check your connection and try again.'
          : 'Zeitüberschreitung bei der Serveranfrage. Bitte Verbindung prüfen und erneut versuchen.'
      );
    }
  }
  if (err instanceof TypeError) {
    return new ApiError(
      0,
      en
        ? 'Network connection failed. Please check your internet connection and try again.'
        : 'Keine Netzwerkverbindung zum Server. Bitte Verbindung prüfen und erneut versuchen.'
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

export function formatApiErrorDetail(
  raw: unknown,
  status: number,
  retryAfterHeader?: string | null
): string {
  const en = getCurrentLang() === 'en';
  if (Array.isArray(raw)) {
    const msgs = raw
      .map((item) => {
        if (item && typeof item === 'object' && 'msg' in item) {
          return String((item as { msg: unknown }).msg);
        }
        return JSON.stringify(item);
      })
      .join('; ');
    return formatApiErrorDetail(msgs, status, retryAfterHeader);
  }
  const text =
    raw == null
      ? ''
      : typeof raw === 'string'
        ? raw.trim()
        : JSON.stringify(raw);
  if (status === 429) {
    const waitHint = retryAfterHeader ? ` (${retryAfterHeader}s)` : '';
    return en
      ? `Too many requests${waitHint}. Please wait a moment and try again.`
      : `Zu viele Anfragen${waitHint}. Bitte einen Moment warten und erneut versuchen.`;
  }
  if (status === 413) {
    return en
      ? 'The uploaded payload exceeds the maximum allowed size.'
      : 'Die übertragene Datei überschreitet die zulässige Maximalgröße.';
  }
  if (status === 502 || status === 503 || status === 504) {
    return en
      ? `Service temporarily unavailable (HTTP ${status}). Please try again shortly.`
      : `Dienst vorübergehend nicht erreichbar (HTTP ${status}). Bitte in Kürze erneut versuchen.`;
  }
  if (
    !text ||
    text.startsWith('<!DOCTYPE') ||
    text.startsWith('<html') ||
    text === 'Internal Server Error'
  ) {
    if (status >= 500) {
      return en
        ? `Server error (HTTP ${status}). Please try again.`
        : `Serverfehler (HTTP ${status}). Bitte erneut versuchen.`;
    }
    return en ? `HTTP error ${status}` : `HTTP-Fehler ${status}`;
  }
  if (text.includes('ends_at must be after starts_at')) {
    return en
      ? 'End time must be after start time.'
      : 'Die Endzeit muss nach der Startzeit liegen.';
  }
  if (text.includes('Meeting URL does not match provider')) {
    return en
      ? 'The meeting URL does not match a supported conference provider (Google Meet, Microsoft Teams, Webex, or Zoom).'
      : 'Die eingegebene Meeting-URL passt nicht zum gewählten Konferenzsystem (Google Meet, Microsoft Teams, Webex oder Zoom).';
  }
  if (text.includes('Recording duration exceeds maximum')) {
    return en
      ? 'The scheduled recording duration exceeds the configured maximum.'
      : 'Die geplante Aufnahmedauer überschreitet das zulässige Maximum.';
  }
  if (text.includes('Active meeting capacity reached')) {
    return en
      ? 'Maximum concurrent meeting capacity reached on this cluster.'
      : 'Die maximale Anzahl gleichzeitiger Meeting-Aufzeichnungen auf dem Cluster ist erreicht.';
  }
  if (text.includes('Provider is not enabled')) {
    return en
      ? 'This conference provider is currently disabled on this instance.'
      : 'Dieses Konferenzsystem ist auf dieser Instanz derzeit nicht aktiviert.';
  }
  return text;
}

export function validateMeetingUrlClient(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const en = getCurrentLang() === 'en';
  if (!trimmed) {
    return en
      ? 'Please enter a meeting link.'
      : 'Bitte einen Konferenz-Link eingeben.';
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return en
      ? 'Please enter a complete URL starting with https:// (e.g. https://meet.google.com/…).'
      : 'Bitte eine vollständige URL mit https:// eingeben (z. B. https://meet.google.com/…).';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return en
      ? 'Only http:// and https:// meeting links are supported.'
      : 'Es werden nur Konferenz-Links mit https:// oder http:// unterstützt.';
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

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(
  path: string,
  token: string,
  options: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS
): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (token) {
    headers.set('Authorization', `Bearer ${normalizeBearerToken(token)}`);
  }
  if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const { init, cleanup } = withCombinedTimeout({ ...options, headers }, timeoutMs);
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if (options.signal?.aborted) {
      throw err;
    }
    throw normalizeFetchError(err);
  } finally {
    cleanup();
  }
  if (!res.ok) {
    const retryAfter = res.headers.get('retry-after');
    let rawDetail: unknown = res.statusText;
    try {
      const err = await res.json();
      if (err?.detail !== undefined) {
        rawDetail = err.detail;
      }
    } catch {
      // ignore non-json error bodies
    }
    const detail = formatApiErrorDetail(rawDetail, res.status, retryAfter);
    throw new ApiError(res.status, detail || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export async function askProtocolArchive(
  token: string,
  payload: {
    question: string;
    recording_id?: string;
    provider?: string;
  },
  signal?: AbortSignal
): Promise<ProtocolAskResponse> {
  return apiRequest<ProtocolAskResponse>(
    '/v1/search/ask',
    token,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    },
    60_000
  );
}

export interface RecordingsFilter {
  provider?: string;
  participation?: string;
  processing?: string;
  q?: string;
  cursor?: string | null;
  limit?: number;
}

export async function fetchRecordings(
  token: string,
  filter: RecordingsFilter
): Promise<{ items: RecordingSummary[]; next_cursor: string | null }> {
  const params = new URLSearchParams({
    limit: String(filter.limit ?? 100),
    order: 'desc',
  });
  if (filter.provider) params.set('provider', filter.provider);
  if (filter.participation) params.set('participation', filter.participation);
  if (filter.processing) params.set('processing', filter.processing);
  if (filter.q && filter.q.trim()) params.set('q', filter.q.trim());
  if (filter.cursor) params.set('cursor', filter.cursor);
  return apiRequest(`/v1/recordings?${params.toString()}`, token);
}

export async function fetchRecordingDetail(
  token: string,
  recordingId: string
): Promise<RecordingDetail> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}`, token);
}

export async function fetchTranscript(
  token: string,
  recordingId: string
): Promise<TranscriptExport> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/transcript`, token);
}

export async function fetchCalendar(token: string): Promise<{
  events: CalendarEvent[];
  connections?: CalendarConnectionInfo[];
  synced_events?: CalendarSyncedEventInfo[];
}> {
  return apiRequest('/v1/calendar', token);
}

export async function fetchMcpGrants(token: string): Promise<McpGrantsResponse> {
  return apiRequest('/v1/mcp/grants', token);
}

export async function revokeMcpGrant(
  token: string,
  grantId: string
): Promise<{ revoked: boolean; id: string }> {
  return apiRequest(`/v1/mcp/grants/${encodeURIComponent(grantId)}`, token, {
    method: 'DELETE',
  });
}

export async function syncCalendarConnection(
  token: string,
  connectionId: string
): Promise<{
  connection: CalendarConnectionInfo;
  synced_events: CalendarSyncedEventInfo[];
}> {
  return apiRequest(
    `/v1/calendar/oauth/connections/${encodeURIComponent(connectionId)}/sync`,
    token,
    { method: 'POST' }
  );
}

export async function disconnectCalendarConnection(
  token: string,
  connectionId: string
): Promise<{ deleted: boolean; id: string }> {
  return apiRequest(
    `/v1/calendar/oauth/connections/${encodeURIComponent(connectionId)}`,
    token,
    { method: 'DELETE' }
  );
}

export async function updateCalendarConnection(
  token: string,
  connectionId: string,
  payload: {
    skip_private_events?: boolean;
    skip_one_on_one?: boolean;
  }
): Promise<CalendarConnectionInfo> {
  return apiRequest(
    `/v1/calendar/oauth/connections/${encodeURIComponent(connectionId)}`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  );
}

export async function toggleCalendarSyncedEvent(
  token: string,
  eventId: string,
  enabled: boolean,
  scope: 'event' | 'series' = 'event'
): Promise<CalendarSyncedEventInfo> {
  return apiRequest(
    `/v1/calendar/oauth/events/${encodeURIComponent(eventId)}/toggle`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({ enabled, scope }),
    }
  );
}

export async function fetchCalendarEventPreviousContext(
  token: string,
  eventId: string
): Promise<PreviousSeriesContextResponse> {
  return apiRequest(
    `/v1/calendar/oauth/events/${encodeURIComponent(eventId)}/previous-context`,
    token
  );
}

export async function updateCalendarEventTemplate(
  token: string,
  eventId: string,
  templateId: string | null,
  scope: 'event' | 'series' = 'series'
): Promise<CalendarSyncedEventInfo> {
  return apiRequest(
    `/v1/calendar/oauth/events/${encodeURIComponent(eventId)}/template`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify({ template_id: templateId, scope }),
    }
  );
}

export async function fetchSummaryTemplates(
  token: string,
  lang?: 'de' | 'en'
): Promise<SummaryTemplateListResponse> {
  const qs = lang ? `?lang=${encodeURIComponent(lang)}` : '';
  return apiRequest(`/v1/summary-templates${qs}`, token);
}

export async function createSummaryTemplate(
  token: string,
  payload: {
    name: string;
    when_to_use?: string;
    auto_select?: boolean;
    summary_guidance?: string;
    sections: SummaryTemplateSection[];
    slug?: string | null;
  }
): Promise<SummaryTemplateItem> {
  return apiRequest('/v1/summary-templates', token, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateSummaryTemplate(
  token: string,
  templateId: string,
  payload: {
    name?: string;
    when_to_use?: string;
    auto_select?: boolean;
    summary_guidance?: string;
    sections?: SummaryTemplateSection[];
  }
): Promise<SummaryTemplateItem> {
  return apiRequest(`/v1/summary-templates/${encodeURIComponent(templateId)}`, token, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function deleteSummaryTemplate(
  token: string,
  templateId: string
): Promise<{ deleted: boolean; id: string }> {
  return apiRequest(`/v1/summary-templates/${encodeURIComponent(templateId)}`, token, {
    method: 'DELETE',
  });
}

export async function previewSummaryTemplate(
  token: string,
  payload: {
    recording_id: string;
    name: string;
    when_to_use?: string;
    auto_select?: boolean;
    summary_guidance?: string;
    sections: SummaryTemplateSection[];
  }
): Promise<{ summary: ProtocolSummary }> {
  return apiRequest('/v1/summary-templates/preview', token, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function createRecording(
  token: string,
  payload: {
    meeting_url: string;
    starts_at: string;
    ends_at: string;
    title?: string | null;
    guest_name?: string | null;
    language?: string | null;
    template_id?: string | null;
  }
): Promise<RecordingSummary> {
  const key = 'ui-' + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
  return apiRequest('/v1/recordings', token, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify(payload),
  });
}

export async function cancelRecording(
  token: string,
  recordingId: string
): Promise<RecordingSummary> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/cancel`, token, {
    method: 'POST',
  });
}

export async function deleteRecording(
  token: string,
  recordingId: string
): Promise<{ deleted: boolean; id: string }> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}`, token, {
    method: 'DELETE',
  });
}

export async function rejoinRecording(
  token: string,
  recordingId: string
): Promise<RecordingSummary> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/rejoin`, token, {
    method: 'POST',
  });
}

export async function retryMailDelivery(
  token: string,
  recordingId: string
): Promise<unknown> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/delivery/retry`, token, {
    method: 'POST',
  });
}

export async function issueReaderToken(
  token: string,
  recordingId: string
): Promise<{ recording_id: string; reader_token: string; ui_token: string }> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/reader-token`, token, {
    method: 'POST',
  });
}

export async function linkRecordingInCalendar(
  token: string,
  recordingId: string
): Promise<{
  updated_events: number;
  status: string;
  protocol_url: string | null;
  calendar_link_synced_at?: string;
}> {
  return apiRequest(
    `/v1/recordings/${encodeURIComponent(recordingId)}/calendar-link`,
    token,
    {
      method: 'POST',
    }
  );
}

export async function claimRecordingAccess(
  accountToken: string,
  recordingId: string,
  readerToken: string
): Promise<{ claimed: boolean; recording_id: string }> {
  return apiRequest(
    `/v1/recordings/${encodeURIComponent(recordingId)}/claim-access`,
    accountToken,
    {
      method: 'POST',
      body: JSON.stringify({ reader_token: readerToken }),
    }
  );
}

export async function updateRecordingProtocol(
  token: string,
  recordingId: string,
  payload: {
    title?: string | null;
    language?: string | null;
    notes?: string | null;
    blend_notes_in_summary?: boolean;
    template_id?: string | null;
    summary?: {
      summary: string;
      decisions?: Array<{ text: string; timestamp?: string; offset_seconds?: number }>;
      topics: Array<{ title: string; details: string; timestamp?: string; offset_seconds?: number }>;
      action_items: Array<{
        owner: string;
        task: string;
        due?: string;
        timestamp?: string;
        offset_seconds?: number;
      }>;
    } | null;
    speaker_overrides?: Record<string, string>;
    term_replacements?: Record<string, string>;
    segment_edits?: Record<string, string>;
  }
): Promise<TranscriptExport> {
  return apiRequest(
    `/v1/recordings/${encodeURIComponent(recordingId)}`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  );
}

export async function fetchGlossary(token: string): Promise<GlossaryOverview> {
  return apiRequest('/v1/glossary', token);
}

export async function upsertGlossaryEntries(
  token: string,
  payload: {
    scope?: GlossaryScope | 'auto';
    term?: string;
    aliases?: string[] | string;
    raw_text?: string;
    replace_aliases?: boolean;
    previous_term_key?: string;
  }
): Promise<GlossaryOverview & { scope: GlossaryScope }> {
  return apiRequest('/v1/glossary/entries', token, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function deleteGlossaryEntry(
  token: string,
  termKey: string,
  scope: GlossaryScope | 'auto' = 'auto'
): Promise<GlossaryOverview & { deleted: boolean; scope: GlossaryScope }> {
  const params = new URLSearchParams({
    term_key: termKey,
    scope,
  });
  return apiRequest(`/v1/glossary/entries?${params.toString()}`, token, {
    method: 'DELETE',
  });
}

export async function generateRecordingSummary(
  token: string,
  recordingId: string,
  templateId?: string | null
): Promise<{ summary: ProtocolSummary }> {
  return apiRequest(
    `/v1/recordings/${encodeURIComponent(recordingId)}/summary`,
    token,
    {
      method: 'POST',
      ...(templateId ? { body: JSON.stringify({ template_id: templateId }) } : {}),
    }
  );
}

export async function fetchAudioSnippetBlobUrl(
  token: string,
  recordingId: string,
  streamId: string | undefined,
  start: number,
  end: number
): Promise<string> {
  const params = new URLSearchParams({
    start: String(Math.max(0, start)),
    end: String(Math.max(start + 0.5, end)),
  });
  if (streamId) {
    params.set('stream_id', streamId);
  }
  let res: Response;
  try {
    res = await fetch(
      `/v1/recordings/${encodeURIComponent(recordingId)}/audio-snippet?${params.toString()}`,
      withDefaultTimeout({
        headers: { Authorization: `Bearer ${normalizeBearerToken(token)}` },
      })
    );
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    const en = getCurrentLang() === 'en';
    if (res.status === 404 || res.status === 410) {
      throw new ApiError(
        res.status,
        en
          ? 'Audio snippet unavailable (raw audio may have expired under retention policy).'
          : 'Audio-Ausschnitt nicht verfügbar (Roh-Audio evtl. nach Aufbewahrungsfrist gelöscht).'
      );
    }
    throw new ApiError(
      res.status,
      formatApiErrorDetail(res.statusText, res.status, res.headers.get('retry-after'))
    );
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function fetchKeyframeBlobUrl(
  imagePath: string,
  token?: string
): Promise<string> {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${normalizeBearerToken(token)}`;
  }
  let res: Response;
  try {
    res = await fetch(imagePath, withDefaultTimeout({ headers }));
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      getCurrentLang() === 'en' ? 'Slide unavailable.' : 'Folie nicht verfügbar.'
    );
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function deleteRecordingKeyframe(
  token: string,
  recordingId: string,
  keyframeId: string
): Promise<void> {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${normalizeBearerToken(token)}`;
  }
  let res: Response;
  try {
    res = await fetch(
      `/v1/recordings/${encodeURIComponent(recordingId)}/keyframes/${encodeURIComponent(keyframeId)}`,
      withDefaultTimeout({
        method: 'DELETE',
        headers,
      })
    );
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    let rawDetail: unknown = res.statusText;
    try {
      const err = await res.json();
      if (err?.detail !== undefined) {
        rawDetail = err.detail;
      }
    } catch {
      // ignore empty/non-JSON error bodies
    }
    throw new ApiError(
      res.status,
      formatApiErrorDetail(rawDetail, res.status, res.headers.get('retry-after'))
    );
  }
}

export async function importCalendarPayload(
  token: string,
  rawContent: string
): Promise<{ events: CalendarEvent[] }> {
  const mode = parseTokenAuthMode(token);
  const senderEmail =
    mode.kind === 'operator' && mode.user?.email
      ? mode.user.email
      : 'ui-import@wortlaut.example.org';
  const body = rawContent.includes('BEGIN:VCALENDAR') && !rawContent.toLowerCase().includes('from:')
    ? [
        `From: ${senderEmail}`,
        'To: wortlaut@wortlaut.example.org',
        `X-Wortlaut-Authenticated-Sender: ${senderEmail}`,
        'MIME-Version: 1.0',
        'Content-Type: text/calendar; charset="utf-8"; method=REQUEST',
        '',
        rawContent.trim(),
        '',
      ].join('\r\n')
    : rawContent;

  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'message/rfc822',
  });
  let res: Response;
  try {
    res = await fetch(
      '/v1/calendar/messages',
      withDefaultTimeout({
        method: 'POST',
        headers,
        body,
      })
    );
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    let rawDetail: unknown = res.statusText;
    try {
      const err = await res.json();
      if (err?.detail !== undefined) rawDetail = err.detail;
    } catch {
      // ignore
    }
    throw new ApiError(
      res.status,
      formatApiErrorDetail(rawDetail, res.status, res.headers.get('retry-after'))
    );
  }
  return (await res.json()) as { events: CalendarEvent[] };
}

export async function fetchExportText(
  token: string,
  recordingId: string,
  format: 'txt' | 'vtt' | 'json' | 'md'
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(
      `/v1/recordings/${encodeURIComponent(recordingId)}/exports/${format}`,
      withDefaultTimeout({
        headers: { Authorization: `Bearer ${normalizeBearerToken(token)}` },
      })
    );
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    let rawDetail: unknown = res.statusText;
    try {
      const err = await res.json();
      if (err?.detail !== undefined) rawDetail = err.detail;
    } catch {
      // ignore
    }
    throw new ApiError(
      res.status,
      formatApiErrorDetail(rawDetail, res.status, res.headers.get('retry-after'))
    );
  }
  return await res.text();
}

export async function downloadExportFile(
  token: string,
  recordingId: string,
  format: 'txt' | 'vtt' | 'json' | 'md'
): Promise<void> {
  const content = await fetchExportText(token, recordingId, format);
  const mime =
    format === 'md'
      ? 'text/markdown;charset=utf-8'
      : format === 'json'
        ? 'application/json;charset=utf-8'
        : format === 'vtt'
          ? 'text/vtt;charset=utf-8'
          : 'text/plain;charset=utf-8';
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `wortlaut-${recordingId}.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function formatDurationClock(seconds: number): string {
  const totalSec = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatWallClockTime(
  offsetSeconds: number,
  timeOriginUtc?: string | null
): string {
  if (timeOriginUtc) {
    const originMs = Date.parse(timeOriginUtc);
    if (Number.isFinite(originMs)) {
      const dt = new Date(
        originMs + Math.max(0, Number(offsetSeconds) || 0) * 1000
      );
      return dt.toLocaleTimeString('de-DE', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    }
  }
  return formatDurationClock(offsetSeconds);
}

export function getSourceFilterKey(src: SourceSummary): string {
  const pids = (src.signaled_participant_ids || []).filter(Boolean);
  if (pids.length > 1) {
    return `participants:${pids.join(',')}`;
  }
  if (src.signaled_participant_id) {
    return `participant:${src.signaled_participant_id}`;
  }
  if (src.participant_name) {
    return `name:${src.participant_name}`;
  }
  return src.provider_source_id;
}

export function matchesSourceFilter(
  seg: TranscriptSegment,
  filterKey: string
): boolean {
  if (filterKey.startsWith('participants:')) {
    const targetPids = new Set(
      filterKey.slice('participants:'.length).split(',').filter(Boolean)
    );
    const segPid = seg.participant_id || seg.speaker_id;
    return Boolean(segPid && targetPids.has(segPid));
  }
  if (filterKey.startsWith('participant:')) {
    const targetPid = filterKey.slice('participant:'.length);
    const segPid = seg.participant_id || seg.speaker_id;
    return segPid === targetPid;
  }
  if (filterKey.startsWith('name:')) {
    const targetName = filterKey.slice('name:'.length);
    const segName = seg.participant_name || seg.speaker_name;
    return segName === targetName;
  }
  return seg.provider_source_id === filterKey;
}

export function matchesKeyframeSourceFilter(
  kf: RecordingKeyframe,
  filterKey: string
): boolean {
  if (!filterKey || filterKey === 'all') return true;
  if (filterKey.startsWith('participants:')) {
    const targetPids = new Set(
      filterKey.slice('participants:'.length).split(',').filter(Boolean)
    );
    return Boolean(kf.participant_id && targetPids.has(kf.participant_id));
  }
  if (filterKey.startsWith('participant:')) {
    return kf.participant_id === filterKey.slice('participant:'.length);
  }
  if (filterKey.startsWith('name:')) {
    return kf.presenter === filterKey.slice('name:'.length);
  }
  if (filterKey.startsWith('speaker:')) {
    return kf.presenter === filterKey.slice('speaker:'.length);
  }
  if (filterKey.startsWith('source:')) {
    return kf.provider_source_id === filterKey.slice('source:'.length);
  }
  return kf.provider_source_id === filterKey;
}

export function formatDurationHuman(seconds: number): string {
  const totalSec = Math.max(0, Math.round(Number(seconds) || 0));
  if (totalSec === 0) return '0s';
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m === 0) return `${s}s`;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

export function isProblemRecording(r: RecordingSummary): boolean {
  const reason = r.participation_reason;
  const samples = r.quality?.durable_sample_count || 0;
  const cleanStop =
    !reason ||
    reason === 'normal' ||
    reason === 'room_empty' ||
    reason === 'meeting_ended' ||
    reason === 'source_binding_unverified' ||
    ((reason === 'cancelled' || reason === 'deadline') && samples > 0);
  return r.processing === 'failed' || (r.participation === 'ended' && !cleanStop);
}

export function formatRecordingTitle(rec: {
  title: string | null;
  provider: Provider;
  starts_at: string;
}): string {
  if (rec.title && rec.title.trim()) {
    return rec.title.trim();
  }
  const locale = getCurrentLang() === 'en' ? 'en-US' : 'de-DE';
  const dateStr = new Date(rec.starts_at).toLocaleString(locale, {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${PROVIDER_LABELS[rec.provider] || rec.provider} (${dateStr})`;
}
