import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

export type UiLang =
  | 'de'
  | 'en'
  | 'fr'
  | 'es'
  | 'it'
  | 'pt'
  | 'nl'
  | 'pl'
  | 'cs'
  | 'da'
  | 'sv'
  | 'fi'
  | 'hu'
  | 'ro'
  | 'el'
  | 'mk'
  | 'ru'
  | 'tr'
  | 'ar'
  | 'fa'
  | 'hi'
  | 'zh'
  | 'yue'
  | 'ja'
  | 'ko'
  | 'th'
  | 'vi'
  | 'id'
  | 'ms'
  | 'fil';

export type TextDir = 'ltr' | 'rtl';

export interface UiLanguageMeta {
  code: UiLang;
  asrId: string;
  bcp47: string;
  de: string;
  en: string;
  native: string;
  dir: TextDir;
}

export const UI_LANGUAGES: ReadonlyArray<UiLanguageMeta> = [
  { code: 'de', asrId: 'German', bcp47: 'de-DE', de: 'Deutsch', en: 'German', native: 'Deutsch', dir: 'ltr' },
  { code: 'en', asrId: 'English', bcp47: 'en-US', de: 'Englisch', en: 'English', native: 'English', dir: 'ltr' },
  { code: 'fr', asrId: 'French', bcp47: 'fr-FR', de: 'Französisch', en: 'French', native: 'Français', dir: 'ltr' },
  { code: 'es', asrId: 'Spanish', bcp47: 'es-ES', de: 'Spanisch', en: 'Spanish', native: 'Español', dir: 'ltr' },
  { code: 'it', asrId: 'Italian', bcp47: 'it-IT', de: 'Italienisch', en: 'Italian', native: 'Italiano', dir: 'ltr' },
  { code: 'pt', asrId: 'Portuguese', bcp47: 'pt-PT', de: 'Portugiesisch', en: 'Portuguese', native: 'Português', dir: 'ltr' },
  { code: 'nl', asrId: 'Dutch', bcp47: 'nl-NL', de: 'Niederländisch', en: 'Dutch', native: 'Nederlands', dir: 'ltr' },
  { code: 'pl', asrId: 'Polish', bcp47: 'pl-PL', de: 'Polnisch', en: 'Polish', native: 'Polski', dir: 'ltr' },
  { code: 'cs', asrId: 'Czech', bcp47: 'cs-CZ', de: 'Tschechisch', en: 'Czech', native: 'Čeština', dir: 'ltr' },
  { code: 'da', asrId: 'Danish', bcp47: 'da-DK', de: 'Dänisch', en: 'Danish', native: 'Dansk', dir: 'ltr' },
  { code: 'sv', asrId: 'Swedish', bcp47: 'sv-SE', de: 'Schwedisch', en: 'Swedish', native: 'Svenska', dir: 'ltr' },
  { code: 'fi', asrId: 'Finnish', bcp47: 'fi-FI', de: 'Finnisch', en: 'Finnish', native: 'Suomi', dir: 'ltr' },
  { code: 'hu', asrId: 'Hungarian', bcp47: 'hu-HU', de: 'Ungarisch', en: 'Hungarian', native: 'Magyar', dir: 'ltr' },
  { code: 'ro', asrId: 'Romanian', bcp47: 'ro-RO', de: 'Rumänisch', en: 'Romanian', native: 'Română', dir: 'ltr' },
  { code: 'el', asrId: 'Greek', bcp47: 'el-GR', de: 'Griechisch', en: 'Greek', native: 'Ελληνικά', dir: 'ltr' },
  { code: 'mk', asrId: 'Macedonian', bcp47: 'mk-MK', de: 'Mazedonisch', en: 'Macedonian', native: 'Македонски', dir: 'ltr' },
  { code: 'ru', asrId: 'Russian', bcp47: 'ru-RU', de: 'Russisch', en: 'Russian', native: 'Русский', dir: 'ltr' },
  { code: 'tr', asrId: 'Turkish', bcp47: 'tr-TR', de: 'Türkisch', en: 'Turkish', native: 'Türkçe', dir: 'ltr' },
  { code: 'ar', asrId: 'Arabic', bcp47: 'ar-SA', de: 'Arabisch', en: 'Arabic', native: 'العربية', dir: 'rtl' },
  { code: 'fa', asrId: 'Persian', bcp47: 'fa-IR', de: 'Persisch', en: 'Persian', native: 'فارسی', dir: 'rtl' },
  { code: 'hi', asrId: 'Hindi', bcp47: 'hi-IN', de: 'Hindi', en: 'Hindi', native: 'हिन्दी', dir: 'ltr' },
  { code: 'zh', asrId: 'Chinese', bcp47: 'zh-CN', de: 'Chinesisch', en: 'Chinese', native: '中文', dir: 'ltr' },
  { code: 'yue', asrId: 'Cantonese', bcp47: 'zh-HK', de: 'Kantonesisch', en: 'Cantonese', native: '粵語', dir: 'ltr' },
  { code: 'ja', asrId: 'Japanese', bcp47: 'ja-JP', de: 'Japanisch', en: 'Japanese', native: '日本語', dir: 'ltr' },
  { code: 'ko', asrId: 'Korean', bcp47: 'ko-KR', de: 'Koreanisch', en: 'Korean', native: '한국어', dir: 'ltr' },
  { code: 'th', asrId: 'Thai', bcp47: 'th-TH', de: 'Thailändisch', en: 'Thai', native: 'ไทย', dir: 'ltr' },
  { code: 'vi', asrId: 'Vietnamese', bcp47: 'vi-VN', de: 'Vietnamesisch', en: 'Vietnamese', native: 'Tiếng Việt', dir: 'ltr' },
  { code: 'id', asrId: 'Indonesian', bcp47: 'id-ID', de: 'Indonesisch', en: 'Indonesian', native: 'Bahasa Indonesia', dir: 'ltr' },
  { code: 'ms', asrId: 'Malay', bcp47: 'ms-MY', de: 'Malaiisch', en: 'Malay', native: 'Bahasa Melayu', dir: 'ltr' },
  { code: 'fil', asrId: 'Filipino', bcp47: 'fil-PH', de: 'Filipino', en: 'Filipino', native: 'Tagalog', dir: 'ltr' },
];

const UI_LANG_BY_CODE = new Map<string, UiLanguageMeta>(
  UI_LANGUAGES.map((item) => [item.code, item])
);
const UI_LANG_BY_ASR_ID = new Map<string, UiLanguageMeta>(
  UI_LANGUAGES.map((item) => [item.asrId.toLowerCase(), item])
);

export type ExtraUiLang = Exclude<UiLang, 'de' | 'en'>;

const LOCALE_LOADERS: Record<
  ExtraUiLang,
  () => Promise<{ default: Record<string, string> }>
> = {
  fr: () => import('./locales/fr.json'),
  es: () => import('./locales/es.json'),
  it: () => import('./locales/it.json'),
  pt: () => import('./locales/pt.json'),
  nl: () => import('./locales/nl.json'),
  pl: () => import('./locales/pl.json'),
  cs: () => import('./locales/cs.json'),
  da: () => import('./locales/da.json'),
  sv: () => import('./locales/sv.json'),
  fi: () => import('./locales/fi.json'),
  hu: () => import('./locales/hu.json'),
  ro: () => import('./locales/ro.json'),
  el: () => import('./locales/el.json'),
  mk: () => import('./locales/mk.json'),
  ru: () => import('./locales/ru.json'),
  tr: () => import('./locales/tr.json'),
  ar: () => import('./locales/ar.json'),
  fa: () => import('./locales/fa.json'),
  hi: () => import('./locales/hi.json'),
  zh: () => import('./locales/zh.json'),
  yue: () => import('./locales/yue.json'),
  ja: () => import('./locales/ja.json'),
  ko: () => import('./locales/ko.json'),
  th: () => import('./locales/th.json'),
  vi: () => import('./locales/vi.json'),
  id: () => import('./locales/id.json'),
  ms: () => import('./locales/ms.json'),
  fil: () => import('./locales/fil.json'),
};

const catalogCache: Partial<Record<UiLang, Record<string, string>>> = {};
const inflightLoads = new Map<UiLang, Promise<Record<string, string> | null>>();

export function normalizeUiLang(
  raw: string | null | undefined,
  fallback?: UiLang
): UiLang | null {
  const cleaned = (raw || '').trim().toLowerCase().replace(/_/g, '-');
  if (!cleaned) return fallback ?? null;
  if (UI_LANG_BY_CODE.has(cleaned)) return cleaned as UiLang;
  if (
    cleaned === 'zh-hk' ||
    cleaned.startsWith('zh-hk-') ||
    cleaned === 'zh-yue' ||
    cleaned.startsWith('yue-')
  ) {
    return 'yue';
  }
  if (cleaned === 'tl' || cleaned.startsWith('tl-') || cleaned === 'tagalog') {
    return 'fil';
  }
  if (cleaned === 'cmn' || cleaned.startsWith('cmn-') || cleaned === 'zh' || cleaned.startsWith('zh-')) {
    return 'zh';
  }
  if (cleaned === 'jp') return 'ja';
  if (cleaned === 'cz') return 'cs';
  if (cleaned === 'gr') return 'el';
  if (cleaned === 'farsi') return 'fa';
  const byAsr = UI_LANG_BY_ASR_ID.get(cleaned);
  if (byAsr) return byAsr.code;
  const primary = cleaned.split('-', 1)[0];
  if (UI_LANG_BY_CODE.has(primary)) return primary as UiLang;
  if (primary === 'tl') return 'fil';
  return fallback ?? null;
}

export function isRtlLang(lang: UiLang): boolean {
  return UI_LANG_BY_CODE.get(lang)?.dir === 'rtl';
}

export function textDirForLang(lang: UiLang): TextDir {
  return isRtlLang(lang) ? 'rtl' : 'ltr';
}

export function localeTagForLang(lang: UiLang): string {
  return UI_LANG_BY_CODE.get(lang)?.bcp47 ?? 'de-DE';
}

export function getUiLanguageMeta(lang: UiLang): UiLanguageMeta {
  return UI_LANG_BY_CODE.get(lang) ?? UI_LANGUAGES[0];
}

export async function loadLocaleCatalog(
  lang: UiLang
): Promise<Record<string, string> | null> {
  if (lang === 'de' || lang === 'en') {
    return null;
  }
  const existing = catalogCache[lang];
  if (existing) {
    return existing;
  }
  const pending = inflightLoads.get(lang);
  if (pending) {
    return pending;
  }
  const loader = LOCALE_LOADERS[lang];
  if (!loader) {
    return null;
  }
  const promise = loader()
    .then((mod) => {
      const dict = mod?.default ?? {};
      catalogCache[lang] = dict;
      inflightLoads.delete(lang);
      return dict;
    })
    .catch(() => {
      inflightLoads.delete(lang);
      return null;
    });
  inflightLoads.set(lang, promise);
  return promise;
}

const LANG_STORAGE_KEY = 'wortlaut_lang';

let currentModuleLang: UiLang = 'de';

export function loadInitialLang(): UiLang {
  if (typeof window !== 'undefined') {
    try {
      const params = new URLSearchParams(window.location.search);
      const qLang = normalizeUiLang(params.get('lang'));
      if (qLang) {
        currentModuleLang = qLang;
        return qLang;
      }
    } catch {
      // ignore URL parse errors
    }
    try {
      const stored = normalizeUiLang(localStorage.getItem(LANG_STORAGE_KEY));
      if (stored) {
        currentModuleLang = stored;
        return stored;
      }
    } catch {
      // ignore storage errors
    }
    const instDefault = normalizeUiLang(
      window.__WORTLAUT_BOOT__?.instance?.defaultLocale
    );
    if (instDefault) {
      currentModuleLang = instDefault;
      return instDefault;
    }
    if (typeof navigator !== 'undefined') {
      const candidates = Array.isArray(navigator.languages) && navigator.languages.length > 0
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : [];
      for (const candidate of candidates) {
        const matched = normalizeUiLang(candidate);
        if (matched) {
          currentModuleLang = matched;
          return matched;
        }
      }
    }
  }
  return 'de';
}

export async function preloadInitialLocale(): Promise<void> {
  const initial = loadInitialLang();
  if (typeof document !== 'undefined') {
    document.documentElement.lang = initial;
    document.documentElement.dir = textDirForLang(initial);
  }
  await loadLocaleCatalog(initial);
}

export function getCurrentLang(): UiLang {
  return currentModuleLang;
}

export type TranslationVars = Record<string, string | number>;

function interpolate(template: string, vars?: TranslationVars): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, key: string) => {
    const val = vars[key];
    return val === undefined ? full : String(val);
  });
}

export function translateStatic(
  de: string,
  en: string,
  vars?: TranslationVars,
  langOverride?: UiLang
): string {
  const active = langOverride ?? currentModuleLang;
  let template: string;
  if (active === 'de') {
    template = de;
  } else if (active === 'en') {
    template = en;
  } else {
    const dict = catalogCache[active];
    template = (dict && dict[en]) || en;
  }
  return interpolate(template, vars);
}

export interface I18nContextValue {
  lang: UiLang;
  dir: TextDir;
  localeTag: string;
  isLoadingLocale: boolean;
  failedLocale: UiLang | null;
  setLang: (next: UiLang) => void;
  retryFailedLocale: () => void;
  dismissLocaleError: () => void;
  tr: (de: string, en: string, vars?: TranslationVars) => string;
}

const I18nContext = createContext<I18nContextValue>({
  lang: 'de',
  dir: 'ltr',
  localeTag: 'de-DE',
  isLoadingLocale: false,
  failedLocale: null,
  setLang: () => {},
  retryFailedLocale: () => {},
  dismissLocaleError: () => {},
  tr: (de, _en, vars) => interpolate(de, vars),
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<UiLang>(loadInitialLang);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [isLoadingLocale, setIsLoadingLocale] = useState(false);
  const [failedLocale, setFailedLocale] = useState<UiLang | null>(null);
  const pendingSeqRef = useRef(0);

  useEffect(() => {
    currentModuleLang = lang;
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang;
      document.documentElement.dir = textDirForLang(lang);
    }
    if (lang !== 'de' && lang !== 'en' && !catalogCache[lang]) {
      const seq = ++pendingSeqRef.current;
      setIsLoadingLocale(true);
      void loadLocaleCatalog(lang).then((loaded) => {
        if (pendingSeqRef.current !== seq) return;
        setIsLoadingLocale(false);
        if (loaded) {
          setFailedLocale(null);
          setCatalogVersion((v) => v + 1);
        } else {
          setFailedLocale(lang);
        }
      });
    }
  }, [lang]);

  const setLang = useCallback((nextRaw: UiLang) => {
    const next = normalizeUiLang(nextRaw, 'de') ?? 'de';
    const seq = ++pendingSeqRef.current;
    if (next === 'de' || next === 'en' || catalogCache[next]) {
      try {
        localStorage.setItem(LANG_STORAGE_KEY, next);
      } catch {
        // ignore storage errors
      }
      currentModuleLang = next;
      setIsLoadingLocale(false);
      setFailedLocale(null);
      setLangState(next);
      return;
    }
    setIsLoadingLocale(true);
    setFailedLocale(null);
    void loadLocaleCatalog(next).then((loaded) => {
      if (pendingSeqRef.current !== seq) return;
      setIsLoadingLocale(false);
      if (!loaded) {
        // Preserve the currently working locale/dir instead of flipping into
        // untranslated RTL or foreign chrome when offline or chunk fetch fails.
        setFailedLocale(next);
        return;
      }
      try {
        localStorage.setItem(LANG_STORAGE_KEY, next);
      } catch {
        // ignore storage errors
      }
      currentModuleLang = next;
      setCatalogVersion((v) => v + 1);
      setLangState(next);
    });
  }, []);

  const retryFailedLocale = useCallback(() => {
    if (failedLocale) {
      setLang(failedLocale);
    }
  }, [failedLocale, setLang]);

  const dismissLocaleError = useCallback(() => {
    setFailedLocale(null);
  }, []);

  const dir = textDirForLang(lang);
  const localeTag = localeTagForLang(lang);

  const tr = useCallback(
    (de: string, en: string, vars?: TranslationVars): string => {
      void catalogVersion;
      return translateStatic(de, en, vars, lang);
    },
    [lang, catalogVersion]
  );

  const value = useMemo(
    () => ({
      lang,
      dir,
      localeTag,
      isLoadingLocale,
      failedLocale,
      setLang,
      retryFailedLocale,
      dismissLocaleError,
      tr,
    }),
    [
      lang,
      dir,
      localeTag,
      isLoadingLocale,
      failedLocale,
      setLang,
      retryFailedLocale,
      dismissLocaleError,
      tr,
    ]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

const PARTICIPATION_EN: Record<string, string> = {
  scheduled: 'Scheduled',
  starting: 'Starting assistant',
  preparing: 'Starting assistant',
  joining: 'Joining meeting…',
  waiting_admission: 'Waiting in lobby',
  capturing: 'Recording live',
  ended: 'Ended',
  unknown: 'Unknown',
};

const DELIVERY_STATUS_EN: Record<string, string> = {
  not_configured: 'Not configured',
  pending: 'Pending',
  sending: 'Sending…',
  delivered: 'Delivered',
  sent: 'Delivered',
  partial: 'Partially delivered',
  suppressed: 'Suppressed (no email sent)',
  skipped: 'Skipped (no recipient)',
  failed: 'Delivery failed',
  delivery_unknown: 'Status unknown (SMTP timeout)',
};

const DELIVERY_SUPPRESSION_REASON_EN: Record<string, string> = {
  pre_migration_cutoff: 'Completed prior to cutover',
  delivery_window_expired: 'Delivery window (>24h) expired',
  processing_failed: 'Processing failed',
  cancelled: 'Cancelled (no transcript)',
  failed_join: 'Meeting join failed',
  empty_transcript: 'Empty transcript',
  no_recipients: 'No routable recipients',
};

const ATTRIBUTION_STATUS_EN: Record<string, string> = {
  bound: 'Verified participant session',
  unbound: 'Unverified session ID',
  ambiguous: 'Ambiguous track binding',
  unknown: 'Attribution pending',
};

const KEYFRAME_CAPABILITY_EN: Record<string, string> = {
  active: 'Active (screen share detected)',
  unverified: 'Ready (no verified screen share)',
  disabled: 'Disabled',
  unsupported: 'Unsupported (SDK mode)',
};

const PROCESSING_EN: Record<string, string> = {
  pending: 'Pending',
  processing: 'Transcribing',
  completed: 'Completed',
  failed: 'Failed',
};

const FAILURE_REASONS_PAIR: Record<string, readonly [string, string]> = {
  lobby_timeout: [
    'Zeitüberschreitung im Wartebereich (Bot wurde nicht eingelassen)',
    'Lobby wait timed out (assistant was not admitted)',
  ],
  admission_denied: [
    'Beitritt wurde vom Host oder Meeting-Provider abgelehnt',
    'Join request was denied by the host or meeting provider',
  ],
  prejoin_denied: [
    'Meeting-Teilnahme wurde vor dem Beitritt vom Provider verweigert',
    'Meeting participation was denied by the provider before joining',
  ],
  human_verification_required: [
    'Google Meet verlangt eine menschliche Sicherheits-/CAPTCHA-Prüfung',
    'Google Meet requires a human security / CAPTCHA check',
  ],
  consent_required: [
    'Zustimmungsdialog im Meeting blockiert den automatischen Beitritt',
    'An in-meeting consent dialog blocked automatic joining',
  ],
  teams_auth_required: [
    'Microsoft Teams verlangt eine Konto-Anmeldung (Gastbeitritt nicht erlaubt)',
    'Microsoft Teams requires account sign-in (guest join not allowed)',
  ],
  teams_verification_required: [
    'Microsoft Teams verlangt einen Bestätigungscode',
    'Microsoft Teams requires a verification code',
  ],
  teams_prejoin_timeout: [
    'Microsoft Teams Beitrittsseite hat nicht rechtzeitig geladen',
    'Microsoft Teams join page did not load in time',
  ],
  zoom_auth_required: [
    'Zoom verlangt eine Konto-Anmeldung oder E-Mail-Registrierung (anonymer Gastbeitritt nicht erlaubt)',
    'Zoom requires account sign-in or email registration (anonymous guest join not allowed)',
  ],
  zoom_passcode_required: [
    'Zoom verlangt einen Meeting-Kenncode (Passcode fehlt oder ungültig)',
    'Zoom requires a meeting passcode (missing or invalid)',
  ],
  zoom_web_client_disabled: [
    'Der Beitritt über den Zoom Web-Client ist vom Host deaktiviert',
    'Joining via the Zoom web client is disabled by the host',
  ],
  zoom_prejoin_timeout: [
    'Zoom Beitrittsseite hat nicht rechtzeitig geladen',
    'Zoom join page did not load in time',
  ],
  auth_session_missing: [
    'Anmeldesitzung fehlt oder ist abgelaufen',
    'Sign-in session is missing or expired',
  ],
  join_button_missing: [
    'Beitrittsschaltfläche auf der Meeting-Seite nicht gefunden',
    'Join button could not be found on the meeting page',
  ],
  guest_name_missing: [
    'Gast-Namensfeld auf der Meeting-Seite nicht verfügbar',
    'Guest name input field is not available on the meeting page',
  ],
  guest_name_input_failed: [
    'Gastname konnte nicht eingegeben werden',
    'Could not enter the guest display name',
  ],
  meeting_not_found: [
    'Besprechung wurde beim Provider nicht gefunden',
    'Meeting was not found at the provider',
  ],
  missed: [
    'Terminzeitfenster war vor dem Start bereits abgelaufen',
    'Scheduled meeting window already elapsed before start',
  ],
  removed: [
    'Teilnahme wurde von der Konferenz beendet (Anruf für alle beendet oder Bot entfernt)',
    'Participation ended by the conference (call ended for everyone or assistant removed)',
  ],
  room_empty: [
    'Meeting-Raum war für 5 Minuten leer oder ohne Audioaktivität (automatisch verlassen)',
    'Meeting room was empty or silent for 5 minutes (left automatically)',
  ],
  worker_failed: [
    'Worker-Prozess wurde unerwartet beendet',
    'Worker process exited unexpectedly',
  ],
  worker_startup_failed: [
    'Browser-Start im Worker fehlgeschlagen',
    'Browser startup in the worker failed',
  ],
};

export function localizeFailureReasonsMap(
  lang: UiLang,
  bootFallback?: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = { ...(bootFallback || {}) };
  for (const [code, [de, en]] of Object.entries(FAILURE_REASONS_PAIR)) {
    out[code] = translateStatic(de, en, undefined, lang);
  }
  return out;
}

export interface KeyframeStrings {
  screenShareBadge: string;
  slideSnapshotAlt: string;
  openPreview: string;
  closePreview: string;
  deleteSlide: string;
  confirmDeleteSlide: string;
  loadingSlide: string;
  slideUnavailable: string;
  diagHeading: string;
  diagCapability: string;
  diagActiveShare: string;
  diagEvaluatedTicks: string;
  diagEmitted: string;
  diagUploaded: string;
  diagDroppedUnverified: string;
  diagDroppedOptedOut: string;
  diagDroppedQueueFull: string;
}

const KEYFRAME_PAIRS: Record<keyof KeyframeStrings, readonly [string, string]> = {
  screenShareBadge: ['Bildschirmfreigabe', 'Screen share'],
  slideSnapshotAlt: ['Folie aus Bildschirmfreigabe', 'Screen-share slide snapshot'],
  openPreview: ['Folie vergrößern', 'Enlarge slide'],
  closePreview: ['Vorschau schließen', 'Close preview'],
  deleteSlide: ['Folie dauerhaft löschen', 'Delete slide permanently'],
  confirmDeleteSlide: [
    'Diese Bildschirmfreigabe-Folie dauerhaft aus dem Protokoll und Objektspeicher löschen?',
    'Permanently delete this screen-share slide from the protocol and object storage?',
  ],
  loadingSlide: ['Folie lädt…', 'Loading slide…'],
  slideUnavailable: ['Folie nicht verfügbar', 'Slide unavailable'],
  diagHeading: ['Bildschirmfreigabe-Keyframes', 'Screen-Share Keyframes'],
  diagCapability: ['Status', 'Capability'],
  diagActiveShare: ['Aktive Freigabe', 'Active share'],
  diagEvaluatedTicks: ['Geprüfte Ticks (1 Hz)', 'Evaluated ticks (1 Hz)'],
  diagEmitted: ['Erkannte Folienwechsel', 'Emitted slide changes'],
  diagUploaded: ['Gespeicherte Keyframes', 'Uploaded keyframes'],
  diagDroppedUnverified: [
    'Verworfen (Kamera / unbestätigt)',
    'Dropped (camera / unverified)',
  ],
  diagDroppedOptedOut: [
    'Verworfen (Widerspruch / Opt-Out)',
    'Dropped (opted out)',
  ],
  diagDroppedQueueFull: ['Verworfen (Warteschlange voll)', 'Dropped (queue full)'],
};

export function getKeyframeStrings(lang: UiLang): KeyframeStrings {
  return {
    screenShareBadge: translateStatic(...KEYFRAME_PAIRS.screenShareBadge, undefined, lang),
    slideSnapshotAlt: translateStatic(...KEYFRAME_PAIRS.slideSnapshotAlt, undefined, lang),
    openPreview: translateStatic(...KEYFRAME_PAIRS.openPreview, undefined, lang),
    closePreview: translateStatic(...KEYFRAME_PAIRS.closePreview, undefined, lang),
    deleteSlide: translateStatic(...KEYFRAME_PAIRS.deleteSlide, undefined, lang),
    confirmDeleteSlide: translateStatic(...KEYFRAME_PAIRS.confirmDeleteSlide, undefined, lang),
    loadingSlide: translateStatic(...KEYFRAME_PAIRS.loadingSlide, undefined, lang),
    slideUnavailable: translateStatic(...KEYFRAME_PAIRS.slideUnavailable, undefined, lang),
    diagHeading: translateStatic(...KEYFRAME_PAIRS.diagHeading, undefined, lang),
    diagCapability: translateStatic(...KEYFRAME_PAIRS.diagCapability, undefined, lang),
    diagActiveShare: translateStatic(...KEYFRAME_PAIRS.diagActiveShare, undefined, lang),
    diagEvaluatedTicks: translateStatic(...KEYFRAME_PAIRS.diagEvaluatedTicks, undefined, lang),
    diagEmitted: translateStatic(...KEYFRAME_PAIRS.diagEmitted, undefined, lang),
    diagUploaded: translateStatic(...KEYFRAME_PAIRS.diagUploaded, undefined, lang),
    diagDroppedUnverified: translateStatic(...KEYFRAME_PAIRS.diagDroppedUnverified, undefined, lang),
    diagDroppedOptedOut: translateStatic(...KEYFRAME_PAIRS.diagDroppedOptedOut, undefined, lang),
    diagDroppedQueueFull: translateStatic(...KEYFRAME_PAIRS.diagDroppedQueueFull, undefined, lang),
  };
}

export function localizeParticipation(
  state: string,
  lang: UiLang,
  fallbackDe: Record<string, string>
): string {
  const en = PARTICIPATION_EN[state];
  const de = fallbackDe[state];
  if (!en) return de || state;
  return translateStatic(de || en, en, undefined, lang);
}

export function localizeDeliveryStatus(
  status: string,
  lang: UiLang,
  fallbackDe: Record<string, string>
): string {
  const en = DELIVERY_STATUS_EN[status];
  const de = fallbackDe[status];
  if (!en) return de || status;
  return translateStatic(de || en, en, undefined, lang);
}

export function localizeDeliveryReason(
  reason: string,
  lang: UiLang,
  fallbackDe: Record<string, string>
): string {
  const en = DELIVERY_SUPPRESSION_REASON_EN[reason];
  const de = fallbackDe[reason];
  if (!en) return de || reason;
  return translateStatic(de || en, en, undefined, lang);
}

export function localizeAttributionStatus(
  status: string,
  lang: UiLang,
  fallbackDe: Record<string, string>
): string {
  const en = ATTRIBUTION_STATUS_EN[status];
  const de = fallbackDe[status];
  if (!en) return de || status;
  return translateStatic(de || en, en, undefined, lang);
}

export function localizeKeyframeCapability(
  capability: string,
  lang: UiLang,
  fallbackDe: Record<string, string>
): string {
  const en = KEYFRAME_CAPABILITY_EN[capability];
  const de = fallbackDe[capability];
  if (!en) return de || capability;
  return translateStatic(de || en, en, undefined, lang);
}

export function localizeProcessing(
  status: string,
  lang: UiLang,
  fallbackDe: Record<string, string>
): string {
  const en = PROCESSING_EN[status];
  const de = fallbackDe[status];
  if (!en) return de || status;
  return translateStatic(de || en, en, undefined, lang);
}

export const QWEN_ASR_LANGUAGE_META: ReadonlyArray<{
  id: string;
  code: UiLang;
  de: string;
  en: string;
  native: string;
}> = UI_LANGUAGES.map((l) => ({
  id: l.asrId,
  code: l.code,
  de: l.de,
  en: l.en,
  native: l.native,
}));

const ASR_META_BY_ID = new Map(QWEN_ASR_LANGUAGE_META.map((m) => [m.id, m]));

const displayNamesCache = new Map<string, Intl.DisplayNames | null>();

function getLanguageDisplayNames(lang: UiLang): Intl.DisplayNames | null {
  const tag = localeTagForLang(lang);
  if (displayNamesCache.has(tag)) {
    return displayNamesCache.get(tag) ?? null;
  }
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      const dn = new Intl.DisplayNames([tag], { type: 'language' });
      displayNamesCache.set(tag, dn);
      return dn;
    }
  } catch {
    // ignore unsupported Intl.DisplayNames locale
  }
  displayNamesCache.set(tag, null);
  return null;
}

function localizedLanguageName(
  item: { code: UiLang; de: string; en: string; native: string },
  lang: UiLang
): string {
  if (lang === 'de') return item.de;
  if (lang === 'en') return item.en;
  const dn = getLanguageDisplayNames(lang);
  if (dn) {
    try {
      const resolved = dn.of(item.code);
      if (resolved && resolved.toLowerCase() !== item.code.toLowerCase()) {
        return resolved.charAt(0).toUpperCase() + resolved.slice(1);
      }
    } catch {
      // fall through
    }
  }
  return item.native || item.en;
}

export function buildAsrLanguageOptions(
  lang: UiLang,
  currentValue?: string | null
): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [
    {
      value: 'auto',
      label: translateStatic(
        'Sprache automatisch erkennen',
        'Auto-detect language',
        undefined,
        lang
      ),
    },
    {
      value: 'German,English',
      label: translateStatic(
        'Deutsch + Englisch (Zweisprachig)',
        'German + English (Bilingual)',
        undefined,
        lang
      ),
    },
    ...QWEN_ASR_LANGUAGE_META.map((item) => {
      const localName = localizedLanguageName(item, lang);
      const label =
        localName.toLowerCase() === item.native.toLowerCase()
          ? localName
          : `${localName} (${item.native})`;
      return { value: item.id, label };
    }),
  ];
  const cleanCur = (currentValue || '').trim();
  if (
    cleanCur &&
    cleanCur !== '*' &&
    !options.some((o) => o.value === cleanCur)
  ) {
    options.splice(2, 0, {
      value: cleanCur,
      label: formatAsrLanguageLabel(cleanCur, lang),
    });
  }
  return options;
}

export function formatAsrLanguageLabel(
  raw: string | null | undefined,
  lang: UiLang,
  compact = false
): string {
  const clean = (raw || '').trim();
  if (!clean || clean === 'auto' || clean === '*') {
    if (compact) {
      return translateStatic('Auto', 'Auto', undefined, lang);
    }
    return translateStatic(
      'Sprache automatisch erkennen',
      'Auto-detect language',
      undefined,
      lang
    );
  }
  const parts = clean
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts
    .map((p) => {
      const meta = ASR_META_BY_ID.get(p);
      if (!meta) return p;
      return localizedLanguageName(meta, lang);
    })
    .join(' + ');
}

export function formatPercent(value: number, lang: UiLang): string {
  if (lang === 'de') return `${value} %`;
  if (lang === 'en') return `${value}%`;
  try {
    return new Intl.NumberFormat(localeTagForLang(lang), {
      style: 'percent',
      maximumFractionDigits: 0,
    }).format(value / 100);
  } catch {
    return `${value}%`;
  }
}

export function formatShortDate(
  iso: string | null,
  lang: UiLang
): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString(localeTagForLang(lang), {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function formatRelativeDay(offsetDays: -1 | 0 | 1, lang: UiLang): string {
  if (lang === 'de') {
    return offsetDays === 0 ? 'Heute' : offsetDays === 1 ? 'Morgen' : 'Gestern';
  }
  if (lang === 'en') {
    return offsetDays === 0 ? 'Today' : offsetDays === 1 ? 'Tomorrow' : 'Yesterday';
  }
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
      const rtf = new Intl.RelativeTimeFormat(localeTagForLang(lang), {
        numeric: 'auto',
      });
      const formatted = rtf.format(offsetDays, 'day');
      if (formatted) {
        return formatted.charAt(0).toUpperCase() + formatted.slice(1);
      }
    }
  } catch {
    // ignore unsupported locale
  }
  return offsetDays === 0 ? 'Today' : offsetDays === 1 ? 'Tomorrow' : 'Yesterday';
}

export function formatMeetingSlot(
  startsAt: string | null,
  endsAt: string | null | undefined,
  lang: UiLang,
  options: { includeYesterday?: boolean; includeYearIfDifferent?: boolean } = {}
): string {
  const localeTag = localeTagForLang(lang);
  if (!startsAt) return translateStatic('Serie', 'Recurring', undefined, lang);
  const start = new Date(startsAt);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(today.getTime() + 86400000);
  const yesterday = new Date(today.getTime() - 86400000);
  const targetDay = new Date(
    start.getFullYear(),
    start.getMonth(),
    start.getDate()
  );

  let dayPrefix: string;
  if (targetDay.getTime() === today.getTime()) {
    dayPrefix = formatRelativeDay(0, lang);
  } else if (targetDay.getTime() === tomorrow.getTime()) {
    dayPrefix = formatRelativeDay(1, lang);
  } else if (
    options.includeYesterday &&
    targetDay.getTime() === yesterday.getTime()
  ) {
    dayPrefix = formatRelativeDay(-1, lang);
  } else {
    dayPrefix = start.toLocaleDateString(localeTag, {
      weekday: 'short',
      day: '2-digit',
      month: '2-digit',
      ...(options.includeYearIfDifferent &&
      start.getFullYear() !== now.getFullYear()
        ? { year: 'numeric' }
        : {}),
    });
  }

  const startTime = start.toLocaleTimeString(localeTag, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  if (endsAt) {
    const end = new Date(endsAt);
    const endTime = end.toLocaleTimeString(localeTag, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${dayPrefix}, ${startTime} – ${endTime}`;
  }
  return `${dayPrefix}, ${startTime}`;
}
