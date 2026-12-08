import { apiRequest, READER_TOKEN_RE } from './http';
import { translateStatic } from './i18n';
import { getInstanceInfo } from './navigation';
import type {
  AuthMode,
  AuthProviderId,
  AuthProviderOption,
  CalendarConnectionInfo,
  CalendarSyncedEventInfo,
  InstanceInfo,
  PasskeyItem,
  PasswordlessAuthResult,
} from './types';

const STORAGE_KEY = 'meet_api_token';
const READER_SESSION_KEY = 'meet_reader_token';
const OIDC_PKCE_STORAGE_KEY = 'meet_oidc_pkce';
const CALENDAR_OAUTH_PKCE_STORAGE_KEY = 'meet_cal_oauth_pkce';
const USER_TOKEN_RE = /^meet-user-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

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

function decodeBase64UrlBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const raw = atob(padded + '='.repeat(padLen));
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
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
      token: `meet-read-${match[2]}`,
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

export async function startOidcLogin(providerId?: AuthProviderId): Promise<void> {
  const providers = getConfiguredAuthProviders();
  const selected: AuthProviderOption | undefined = providerId
    ? providers.find((p) => p.id === providerId)
    : providers[0];
  if (!selected) {
    throw new Error(
      translateStatic(
        'Anmeldeanbieter ist auf dieser Instanz nicht konfiguriert.',
        'Sign-in provider is not configured on this instance.'
      )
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
      const remote = cfg.providers?.find((p) => p.id === selected.id);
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
        translateStatic(
          'Google-Calendar-OAuth ist auf dieser Instanz noch nicht mit einer Client-ID konfiguriert.',
          'Google Calendar OAuth is not configured with a client ID on this instance.'
        )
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
      translateStatic(
        'Microsoft-365-Kalender-OAuth ist auf dieser Instanz noch nicht mit einer Client-ID konfiguriert.',
        'Microsoft 365 Calendar OAuth is not configured with a client ID on this instance.'
      )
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
      return {
        error: translateStatic(
          'Ungültiger lokaler Kalender-OAuth-PKCE-Status.',
          'Invalid local calendar OAuth PKCE state.'
        ),
      };
    }
    if (errParam) {
      clearToTarget(calStored.returnRecordingId);
      return {
        error: translateStatic(
          'Kalender-Verknüpfung fehlgeschlagen: {detail}',
          'Calendar connection failed: {detail}',
          { detail: errDesc || errParam }
        ),
      };
    }
    if (!code) {
      clearToTarget(calStored.returnRecordingId);
      return null;
    }
    if (!state || state !== calStored.state) {
      clearToTarget(calStored.returnRecordingId);
      return {
        error: translateStatic(
          'Ungültiger Kalender-OAuth-State-Parameter.',
          'Invalid calendar OAuth state parameter.'
        ),
      };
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
            ? translateStatic(
                'Kalender-Verknüpfung fehlgeschlagen: {detail}',
                'Calendar connection failed: {detail}',
                { detail: err.message }
              )
            : translateStatic(
                'Kalender-Verknüpfung fehlgeschlagen.',
                'Calendar connection failed.'
              ),
      };
    }
  }

  const clearCallbackUrl = () => {
    window.history.replaceState(null, '', '/ui');
  };

  if (errParam) {
    sessionStorage.removeItem(OIDC_PKCE_STORAGE_KEY);
    clearCallbackUrl();
    return {
      error: translateStatic(
        'Anmeldung fehlgeschlagen: {detail}',
        'Sign-in failed: {detail}',
        { detail: errDesc || errParam }
      ),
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
      error: translateStatic(
        'Anmeldesitzung abgelaufen (PKCE-Status fehlt). Bitte erneut anmelden.',
        'Sign-in session expired (missing PKCE state). Please try again.'
      ),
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
      error: translateStatic(
        'Ungültiger lokaler PKCE-Status.',
        'Invalid local PKCE state.'
      ),
    };
  }

  if (!state || state !== stored.state) {
    clearCallbackUrl();
    return {
      error: translateStatic(
        'Ungültiger OAuth-State-Parameter.',
        'Invalid OAuth state parameter.'
      ),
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
        `meet-read-${readerMatch[2]}`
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
          ? translateStatic(
              'Anmeldung fehlgeschlagen: {detail}',
              'Sign-in failed: {detail}',
              { detail: err.message }
            )
          : translateStatic('Anmeldung fehlgeschlagen.', 'Sign-in failed.'),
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

async function claimPendingReaderForToken(token: string): Promise<string | null> {
  const activeReader = (sessionStorage.getItem(READER_SESSION_KEY) || '').trim();
  const readerMatch = activeReader ? READER_TOKEN_RE.exec(activeReader) : null;
  if (!readerMatch) return null;
  const recId = readerMatch[1].toLowerCase();
  await claimRecordingAccess(token, recId, `meet-read-${readerMatch[2]}`).catch(() => {});
  return recId;
}

export async function startEmailAuth(
  email: string,
  locale?: string
): Promise<{ challenge_id: string; expires_in: number; cooldown_seconds: number }> {
  return apiRequest('/v1/auth/email/start', '', {
    method: 'POST',
    body: JSON.stringify({ email: email.trim(), locale }),
  });
}

async function finalizePasswordlessLogin(res: PasswordlessAuthResult): Promise<string | null> {
  const claimedRecordingId = await claimPendingReaderForToken(res.token);
  saveTokenToStorage(res.token);
  if (claimedRecordingId && typeof window !== 'undefined') {
    window.history.replaceState(
      null,
      '',
      `/ui#view=meetings&id=${encodeURIComponent(claimedRecordingId)}`
    );
  }
  return claimedRecordingId;
}

async function verifyEmailAuthWithClaim(payload: {
  challengeId: string;
  code?: string;
  token?: string;
}): Promise<{ res: PasswordlessAuthResult; claimedRecordingId: string | null }> {
  const res = await apiRequest<PasswordlessAuthResult>('/v1/auth/email/verify', '', {
    method: 'POST',
    body: JSON.stringify({
      challenge_id: payload.challengeId,
      ...(payload.code ? { code: payload.code } : {}),
      ...(payload.token ? { token: payload.token } : {}),
    }),
  });
  const claimedRecordingId = await finalizePasswordlessLogin(res);
  return { res, claimedRecordingId };
}

export async function verifyEmailAuth(payload: {
  challengeId: string;
  code?: string;
  token?: string;
}): Promise<PasswordlessAuthResult> {
  const { res } = await verifyEmailAuthWithClaim(payload);
  return res;
}

export async function completeEmailMagicLinkIfPresent(): Promise<{
  token?: string;
  hasPasskeys?: boolean;
  claimedRecordingId?: string | null;
  error?: string;
} | null> {
  if (typeof window === 'undefined') return null;
  if (!window.location.pathname.endsWith('/auth/email')) return null;
  const hash = window.location.hash.replace(/^#/, '');
  const params = new URLSearchParams(hash);
  const challengeId = (params.get('c') || '').trim();
  const linkToken = (params.get('t') || '').trim();
  // Immediately clear the magic-link fragment from browser history.
  window.history.replaceState(null, '', '/ui');
  if (!challengeId || !linkToken) {
    return {
      error: translateStatic(
        'Der Anmeldelink ist unvollständig oder ungültig.',
        'The sign-in link is incomplete or invalid.'
      ),
    };
  }
  try {
    const { res, claimedRecordingId } = await verifyEmailAuthWithClaim({
      challengeId,
      token: linkToken,
    });
    return { token: res.token, hasPasskeys: res.has_passkeys, claimedRecordingId };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? err.message
          : translateStatic(
              'Der Anmeldelink ist ungültig oder abgelaufen.',
              'The sign-in link is invalid or expired.'
            ),
    };
  }
}

export function isPasskeySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    Boolean(navigator.credentials)
  );
}

export async function isConditionalPasskeySupported(): Promise<boolean> {
  if (!isPasskeySupported()) return false;
  const pkc = window.PublicKeyCredential as typeof PublicKeyCredential & {
    isConditionalMediationAvailable?: () => Promise<boolean>;
  };
  if (typeof pkc.isConditionalMediationAvailable !== 'function') return false;
  try {
    return await pkc.isConditionalMediationAvailable();
  } catch {
    return false;
  }
}

function defaultPasskeyDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Passkey';
  const ua = navigator.userAgent || '';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Firefox\//i.test(ua)
      ? 'Firefox'
      : /Chrome\//i.test(ua) && !/Chromium/i.test(ua)
        ? 'Chrome'
        : /Safari\//i.test(ua) && !/Chrome|Chromium/i.test(ua)
          ? 'Safari'
          : '';
  const os = /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
      ? 'iPad'
      : /Mac OS X|Macintosh/i.test(ua)
        ? 'Mac'
        : /Android/i.test(ua)
          ? 'Android'
          : /Windows/i.test(ua)
            ? 'Windows'
            : /Linux/i.test(ua)
              ? 'Linux'
              : '';
  if (browser && os) return `${browser} · ${os}`;
  return os || browser || 'Passkey';
}

export async function loginWithPasskey(opts?: {
  conditional?: boolean;
  signal?: AbortSignal;
}): Promise<PasswordlessAuthResult> {
  if (!isPasskeySupported()) {
    throw new Error(
      translateStatic(
        'Passkeys werden von diesem Browser nicht unterstützt.',
        'Passkeys are not supported by this browser.'
      )
    );
  }
  const startRes = await apiRequest<{
    challenge_id: string;
    options: Record<string, unknown>;
  }>('/v1/auth/passkeys/login/options', '', {
    method: 'POST',
    body: '{}',
    signal: opts?.signal,
  });

  const rawOpts = startRes.options as {
    challenge: string;
    rpId?: string;
    timeout?: number;
    userVerification?: UserVerificationRequirement;
    allowCredentials?: Array<{
      id: string;
      type: PublicKeyCredentialType;
      transports?: AuthenticatorTransport[];
    }>;
  };
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: decodeBase64UrlBytes(rawOpts.challenge),
    rpId: rawOpts.rpId,
    timeout: rawOpts.timeout,
    userVerification: rawOpts.userVerification,
    allowCredentials: rawOpts.allowCredentials?.map((c) => ({
      ...c,
      id: decodeBase64UrlBytes(c.id),
    })),
  };

  const credential = (await navigator.credentials.get({
    publicKey,
    mediation: opts?.conditional ? ('conditional' as CredentialMediationRequirement) : 'optional',
    signal: opts?.signal,
  })) as PublicKeyCredential | null;

  if (!credential) {
    throw new Error(
      translateStatic('Passkey-Anmeldung abgebrochen.', 'Passkey sign-in cancelled.')
    );
  }
  const assertion = credential.response as AuthenticatorAssertionResponse;
  const payload = {
    id: credential.id,
    rawId: encodeBase64Url(new Uint8Array(credential.rawId)),
    type: credential.type,
    response: {
      clientDataJSON: encodeBase64Url(new Uint8Array(assertion.clientDataJSON)),
      authenticatorData: encodeBase64Url(new Uint8Array(assertion.authenticatorData)),
      signature: encodeBase64Url(new Uint8Array(assertion.signature)),
      userHandle: assertion.userHandle
        ? encodeBase64Url(new Uint8Array(assertion.userHandle))
        : null,
    },
  };

  const res = await apiRequest<PasswordlessAuthResult>('/v1/auth/passkeys/login/verify', '', {
    method: 'POST',
    body: JSON.stringify({
      challenge_id: startRes.challenge_id,
      credential: payload,
    }),
  });
  await finalizePasswordlessLogin(res);
  return res;
}

export async function registerPasskey(
  token: string,
  deviceLabel?: string
): Promise<PasskeyItem> {
  if (!isPasskeySupported()) {
    throw new Error(
      translateStatic(
        'Passkeys werden von diesem Browser nicht unterstützt.',
        'Passkeys are not supported by this browser.'
      )
    );
  }
  const startRes = await apiRequest<{
    challenge_id: string;
    options: Record<string, unknown>;
  }>('/v1/auth/passkeys/register/options', token, {
    method: 'POST',
    body: '{}',
  });

  const rawOpts = startRes.options as {
    challenge: string;
    rp: PublicKeyCredentialRpEntity;
    user: { id: string; name: string; displayName: string };
    pubKeyCredParams: PublicKeyCredentialParameters[];
    timeout?: number;
    attestation?: AttestationConveyancePreference;
    authenticatorSelection?: AuthenticatorSelectionCriteria;
    excludeCredentials?: Array<{
      id: string;
      type: PublicKeyCredentialType;
      transports?: AuthenticatorTransport[];
    }>;
  };
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: decodeBase64UrlBytes(rawOpts.challenge),
    rp: rawOpts.rp,
    user: {
      ...rawOpts.user,
      id: decodeBase64UrlBytes(rawOpts.user.id),
    },
    pubKeyCredParams: rawOpts.pubKeyCredParams,
    timeout: rawOpts.timeout,
    attestation: rawOpts.attestation,
    authenticatorSelection: rawOpts.authenticatorSelection,
    excludeCredentials: rawOpts.excludeCredentials?.map((c) => ({
      ...c,
      id: decodeBase64UrlBytes(c.id),
    })),
  };

  const credential = (await navigator.credentials.create({
    publicKey,
  })) as PublicKeyCredential | null;

  if (!credential) {
    throw new Error(
      translateStatic('Passkey-Registrierung abgebrochen.', 'Passkey registration cancelled.')
    );
  }
  const attestation = credential.response as AuthenticatorAttestationResponse & {
    getTransports?: () => string[];
  };
  const transports =
    typeof attestation.getTransports === 'function' ? attestation.getTransports() : [];
  const payload = {
    id: credential.id,
    rawId: encodeBase64Url(new Uint8Array(credential.rawId)),
    type: credential.type,
    response: {
      clientDataJSON: encodeBase64Url(new Uint8Array(attestation.clientDataJSON)),
      attestationObject: encodeBase64Url(new Uint8Array(attestation.attestationObject)),
      transports,
    },
  };

  return apiRequest<PasskeyItem>('/v1/auth/passkeys/register/verify', token, {
    method: 'POST',
    body: JSON.stringify({
      challenge_id: startRes.challenge_id,
      credential: payload,
      device_label: (deviceLabel || defaultPasskeyDeviceLabel()).trim(),
    }),
  });
}

export async function listPasskeys(token: string): Promise<PasskeyItem[]> {
  const res = await apiRequest<{ passkeys: PasskeyItem[] }>('/v1/auth/passkeys', token);
  return res.passkeys || [];
}

export async function deletePasskey(token: string, passkeyId: string): Promise<void> {
  await apiRequest(`/v1/auth/passkeys/${encodeURIComponent(passkeyId)}`, token, {
    method: 'DELETE',
  });
}
