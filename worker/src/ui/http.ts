import { translateStatic } from './i18n';

export const READER_TOKEN_RE =
  /^wortlaut-read-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.([A-Za-z0-9_-]+)$/;

export function normalizeBearerToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  const match = READER_TOKEN_RE.exec(trimmed);
  if (match) {
    return `wortlaut-read-${match[2]}`;
  }
  return trimmed;
}

const DEFAULT_FETCH_TIMEOUT_MS = 25000;

export function withDefaultTimeout(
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

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function normalizeFetchError(err: unknown): Error {
  if (err instanceof ApiError) return err;
  if (err && typeof err === 'object' && 'name' in err) {
    const name = String((err as { name?: unknown }).name);
    if (name === 'TimeoutError' || name === 'AbortError') {
      return new ApiError(
        408,
        translateStatic(
          'Zeitüberschreitung bei der Serveranfrage. Bitte Verbindung prüfen und erneut versuchen.',
          'The server did not respond in time. Please check your connection and try again.'
        )
      );
    }
  }
  if (err instanceof TypeError) {
    return new ApiError(
      0,
      translateStatic(
        'Keine Netzwerkverbindung zum Server. Bitte Verbindung prüfen und erneut versuchen.',
        'Network connection failed. Please check your internet connection and try again.'
      )
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

export function formatApiErrorDetail(
  raw: unknown,
  status: number,
  retryAfterHeader?: string | null
): string {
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
    return translateStatic(
      'Zu viele Anfragen{waitHint}. Bitte einen Moment warten und erneut versuchen.',
      'Too many requests{waitHint}. Please wait a moment and try again.',
      { waitHint }
    );
  }
  if (status === 413) {
    return translateStatic(
      'Die übertragene Datei überschreitet die zulässige Maximalgröße.',
      'The uploaded payload exceeds the maximum allowed size.'
    );
  }
  if (status === 502 || status === 503 || status === 504) {
    return translateStatic(
      'Dienst vorübergehend nicht erreichbar (HTTP {status}). Bitte in Kürze erneut versuchen.',
      'Service temporarily unavailable (HTTP {status}). Please try again shortly.',
      { status }
    );
  }
  if (
    !text ||
    text.startsWith('<!DOCTYPE') ||
    text.startsWith('<html') ||
    text === 'Internal Server Error'
  ) {
    if (status >= 500) {
      return translateStatic(
        'Serverfehler (HTTP {status}). Bitte erneut versuchen.',
        'Server error (HTTP {status}). Please try again.',
        { status }
      );
    }
    return translateStatic('HTTP-Fehler {status}', 'HTTP error {status}', { status });
  }
  if (text.includes('ends_at must be after starts_at')) {
    return translateStatic(
      'Die Endzeit muss nach der Startzeit liegen.',
      'End time must be after start time.'
    );
  }
  if (text.includes('Meeting URL does not match provider')) {
    return translateStatic(
      'Die eingegebene Meeting-URL passt nicht zum gewählten Konferenzsystem (Google Meet, Microsoft Teams, Webex oder Zoom).',
      'The meeting URL does not match a supported conference provider (Google Meet, Microsoft Teams, Webex, or Zoom).'
    );
  }
  if (text.includes('Recording duration exceeds maximum')) {
    return translateStatic(
      'Die geplante Aufnahmedauer überschreitet das zulässige Maximum.',
      'The scheduled recording duration exceeds the configured maximum.'
    );
  }
  if (text.includes('Active meeting capacity reached')) {
    return translateStatic(
      'Die maximale Anzahl gleichzeitiger Meeting-Aufzeichnungen auf dem Cluster ist erreicht.',
      'Maximum concurrent meeting capacity reached on this cluster.'
    );
  }
  if (text.includes('Provider is not enabled')) {
    return translateStatic(
      'Dieses Konferenzsystem ist auf dieser Instanz derzeit nicht aktiviert.',
      'This conference provider is currently disabled on this instance.'
    );
  }
  return text;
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
