import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Fingerprint, X } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AppShell } from '@astryxdesign/core/AppShell';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ApiError,
  claimRecordingAccess,
  completeEmailMagicLinkIfPresent,
  completeOidcCallbackIfPresent,
  exitReaderModeToAccount,
  fetchCalendar,
  fetchGlossary,
  fetchMcpGrants,
  fetchRecordingDetail,
  fetchRecordings,
  fetchSummaryTemplates,
  fetchTranscript,
  getInstanceInfo,
  getSavedAccountToken,
  isPasskeySupported,
  isProblemRecording,
  loadInitialToken,
  parseTokenAuthMode,
  readNavStateFromHash,
  registerPasskey,
  saveTokenToStorage,
  startOidcLogin,
  writeNavStateToHash,
} from './api';
import { isPastCalendarSlot } from './components/CalendarSeriesContext';
import { isOnboardingDismissed } from './components/FirstRunOnboarding';
import {
  HeaderBar,
  ReaderTopBar,
  type NavSection,
} from './components/HeaderBar';
import { MeetingDetailView } from './components/MeetingDetailView';
import {
  RecordingSidebar,
  type QuickStatusFilter,
} from './components/RecordingSidebar';
import {
  LiveWaveform,
  UiErrorBoundary,
  useThemeMode,
} from './components/ui/primitives';
import { getUiLanguageMeta, useI18n } from './i18n';
import type { AuthProviderId, PasswordlessAuthResult } from './types';

const AuthGateDialog = lazy(() =>
  import('./components/AuthGateDialog').then((m) => ({
    default: m.AuthGateDialog,
  }))
);
const WelcomeLandingView = lazy(() =>
  import('./components/WelcomeLandingView').then((m) => ({
    default: m.WelcomeLandingView,
  }))
);
const CalendarWorkspace = lazy(() =>
  import('./components/CalendarWorkspace').then((m) => ({
    default: m.CalendarWorkspace,
  }))
);
const CommandPaletteModal = lazy(() =>
  import('./components/CommandPaletteModal').then((m) => ({
    default: m.CommandPaletteModal,
  }))
);
const GlossaryWorkspace = lazy(() =>
  import('./components/GlossaryWorkspace').then((m) => ({
    default: m.GlossaryWorkspace,
  }))
);
const McpWorkspace = lazy(() =>
  import('./components/McpWorkspace').then((m) => ({
    default: m.McpWorkspace,
  }))
);
const NewRecordingDialog = lazy(() =>
  import('./components/NewRecordingDialog').then((m) => ({
    default: m.NewRecordingDialog,
  }))
);
const SystemView = lazy(() =>
  import('./components/SystemView').then((m) => ({
    default: m.SystemView,
  }))
);
const TemplatesWorkspace = lazy(() =>
  import('./components/TemplatesWorkspace').then((m) => ({
    default: m.TemplatesWorkspace,
  }))
);

function WorkspaceFallback() {
  return (
    <div
      className="flex h-full min-h-[240px] items-center justify-center p-8 text-[var(--color-text-secondary)]"
      role="status"
      aria-live="polite"
    >
      <LiveWaveform />
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const { mode, setMode } = useThemeMode();
  const { lang, failedLocale, retryFailedLocale, dismissLocaleError, tr } =
    useI18n();

  const [token, setToken] = useState<string>(() => loadInitialToken());
  const [authDialogOpen, setAuthDialogOpen] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [showPasskeyPrompt, setShowPasskeyPrompt] = useState<boolean>(false);
  const [passkeyPromptBusy, setPasskeyPromptBusy] = useState<boolean>(false);
  const [passkeyPromptError, setPasskeyPromptError] = useState<string | null>(null);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() =>
    isOnboardingDismissed()
  );
  const passkeyPromptBusyRef = useRef<boolean>(false);

  useEffect(() => {
    const syncOnboarding = () => setOnboardingDismissed(isOnboardingDismissed());
    window.addEventListener('meet:onboarding-changed', syncOnboarding);
    return () => {
      window.removeEventListener('meet:onboarding-changed', syncOnboarding);
    };
  }, []);

  const initialNav = useMemo(() => readNavStateFromHash(), []);
  const [activeNav, setActiveNav] = useState<NavSection>(initialNav.view);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialNav.recordingId
  );
  const [focusKeyframeId, setFocusKeyframeId] = useState<string | null>(
    initialNav.keyframeId
  );
  const [focusTimestampSeconds, setFocusTimestampSeconds] = useState<
    number | null
  >(initialNav.timestampSeconds);
  const [focusSection, setFocusSection] = useState<'summary' | 'notes' | null>(
    null
  );
  const [newRecordingOpen, setNewRecordingOpen] = useState<boolean>(false);
  const [newRecordingTab, setNewRecordingTab] = useState<'link' | 'ics'>(
    'link'
  );
  const [commandPaletteOpen, setCommandPaletteOpen] = useState<boolean>(false);

  const [providerFilter, setProviderFilter] = useState<string>('');
  const [quickFilter, setQuickFilter] = useState<QuickStatusFilter>('all');
  const [titleSearch, setTitleSearch] = useState<string>('');
  const [debouncedTitleSearch, setDebouncedTitleSearch] = useState<string>('');
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedTitleSearch(titleSearch.trim());
    }, 250);
    return () => window.clearTimeout(t);
  }, [titleSearch]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      queryClient.invalidateQueries();
    };
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [queryClient]);

  const authMode = useMemo(() => parseTokenAuthMode(token), [token]);
  const hasSavedAccount = Boolean(getSavedAccountToken());

  // Global Cmd+K / Ctrl+K shortcut for CommandPalette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (authMode.kind === 'operator') {
          e.preventDefault();
          setCommandPaletteOpen((open) => !open);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [authMode.kind]);

  const maybePromptPasskeyUpgrade = useCallback(
    (hasPasskeys: boolean | undefined) => {
      const inst = getInstanceInfo();
      if (
        hasPasskeys === false &&
        inst.emailAuth?.passkeysEnabled &&
        isPasskeySupported() &&
        localStorage.getItem('meet_passkey_prompt_dismissed') !== '1'
      ) {
        setShowPasskeyPrompt(true);
      } else {
        setShowPasskeyPrompt(false);
      }
    },
    []
  );

  // Complete Dex OIDC, Calendar OAuth2, or Email Magic Link callback
  useEffect(() => {
    let cancelled = false;
    completeEmailMagicLinkIfPresent().then((emailRes) => {
      if (cancelled || !emailRes) return;
      if (emailRes.error) {
        setAuthError(emailRes.error);
      } else if (emailRes.token) {
        setAuthError(null);
        setToken(emailRes.token);
        if (emailRes.claimedRecordingId) {
          setActiveNav('meetings');
          setSelectedId(emailRes.claimedRecordingId);
        }
        queryClient.invalidateQueries();
        maybePromptPasskeyUpgrade(emailRes.hasPasskeys);
      }
    });
    completeOidcCallbackIfPresent().then((res) => {
      if (cancelled || !res) return;
      if (res.error) {
        setAuthError(res.error);
      } else if (res.token) {
        setAuthError(null);
        setToken(res.token);
      } else if (res.calendarConnected) {
        setAuthError(null);
        if (res.returnRecordingId) {
          setActiveNav('meetings');
          setSelectedId(res.returnRecordingId);
        } else {
          setActiveNav('calendar');
          setSelectedId(null);
        }
        queryClient.invalidateQueries({ queryKey: ['calendar'] });
        queryClient.invalidateQueries({ queryKey: ['transcript'] });
        queryClient.invalidateQueries({ queryKey: ['recordings'] });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [maybePromptPasskeyUpgrade, queryClient]);

  // Keep browser Back/Forward history and hash token links in sync with UI state
  useEffect(() => {
    const onUrlChange = () => {
      if (window.location.hash.includes('token=')) {
        const extracted = loadInitialToken();
        if (extracted) {
          setToken(extracted);
          setAuthError(null);
          queryClient.invalidateQueries();
        }
      }
      const next = readNavStateFromHash();
      setActiveNav(next.view);
      setSelectedId(next.recordingId);
      setFocusKeyframeId(next.keyframeId);
      setFocusTimestampSeconds(next.timestampSeconds);
      setFocusSection(null);
    };
    window.addEventListener('popstate', onUrlChange);
    window.addEventListener('hashchange', onUrlChange);
    return () => {
      window.removeEventListener('popstate', onUrlChange);
      window.removeEventListener('hashchange', onUrlChange);
    };
  }, [queryClient]);

  useEffect(() => {
    if (authMode.kind === 'operator') {
      writeNavStateToHash(activeNav, selectedId);
    }
  }, [authMode.kind, activeNav, selectedId]);

  useEffect(() => {
    if (authMode.kind === 'reader') {
      setSelectedId(authMode.recordingId);
      setActiveNav('meetings');
      const savedAccount = getSavedAccountToken();
      if (savedAccount) {
        let cancelled = false;
        claimRecordingAccess(
          savedAccount,
          authMode.recordingId,
          authMode.token
        )
          .then(() => {
            if (cancelled) return;
            const restored = exitReaderModeToAccount();
            if (restored) {
              setToken(restored);
              queryClient.invalidateQueries();
            }
          })
          .catch(() => {});
        return () => {
          cancelled = true;
        };
      }
    }
    return undefined;
  }, [authMode, queryClient]);

  const handleStartOidcLogin = (providerId?: AuthProviderId) => {
    setAuthError(null);
    startOidcLogin(providerId).catch((err) => {
      setAuthError(err instanceof Error ? err.message : String(err));
    });
  };

  // Health query
  const healthQuery = useQuery({
    queryKey: ['health'],
    queryFn: async () => {
      const res = await fetch('/health/ready');
      await res.body?.cancel().catch(() => {});
      return res.ok;
    },
    refetchInterval: 15000,
    refetchIntervalInBackground: false,
  });

  // Recordings list query (operator only) + cursor pagination for >100 items
  const [olderRecordings, setOlderRecordings] = useState<
    import('./types').RecordingSummary[]
  >([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(
    undefined
  );
  const [loadingMoreRecordings, setLoadingMoreRecordings] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const filterResetKey = `${token}\0${providerFilter}\0${debouncedTitleSearch}`;
  const prevFilterResetKeyRef = useRef(filterResetKey);
  useEffect(() => {
    if (prevFilterResetKeyRef.current === filterResetKey) return;
    prevFilterResetKeyRef.current = filterResetKey;
    setOlderRecordings([]);
    setOlderCursor(undefined);
    setLoadMoreError(null);
  }, [filterResetKey]);

  const recordingsQuery = useQuery({
    queryKey: ['recordings', token, providerFilter, debouncedTitleSearch],
    queryFn: () =>
      fetchRecordings(token, {
        provider: providerFilter || undefined,
        q: debouncedTitleSearch || undefined,
      }),
    enabled: authMode.kind === 'operator',
    refetchInterval: 5000,
    refetchIntervalInBackground: false,
    retry: false,
  });

  useEffect(() => {
    const err = recordingsQuery.error;
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      setAuthError(
        tr(
          'Sitzung abgelaufen oder ungültiger Schlüssel. Bitte melden Sie sich erneut an.',
          'Session expired or invalid key. Please sign in again.'
        )
      );
      saveTokenToStorage('');
      setToken('');
    } else if (recordingsQuery.isSuccess) {
      setAuthError(null);
    }
  }, [recordingsQuery.error, recordingsQuery.isSuccess, tr]);

  const effectiveNextCursor =
    olderCursor !== undefined
      ? olderCursor
      : (recordingsQuery.data?.next_cursor ?? null);

  const handleLoadMoreRecordings = async () => {
    if (!effectiveNextCursor || loadingMoreRecordings) return;
    setLoadingMoreRecordings(true);
    setLoadMoreError(null);
    try {
      const page = await fetchRecordings(token, {
        provider: providerFilter || undefined,
        q: debouncedTitleSearch || undefined,
        cursor: effectiveNextCursor,
      });
      setOlderRecordings((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        const added = page.items.filter((r) => !seen.has(r.id));
        return [...prev, ...added];
      });
      setOlderCursor(page.next_cursor);
    } catch (err) {
      setLoadMoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMoreRecordings(false);
    }
  };

  const rawRecordings = useMemo(() => {
    const firstPage = recordingsQuery.data?.items || [];
    if (olderRecordings.length === 0) return firstPage;
    const seen = new Set(firstPage.map((r) => r.id));
    return [...firstPage, ...olderRecordings.filter((r) => !seen.has(r.id))];
  }, [recordingsQuery.data?.items, olderRecordings]);

  // Client-side quick status filter + human-first ordering:
  // 1. Live/active recordings first,
  // 2. Recent/ended recordings sorted by starts_at DESC (newest first),
  // 3. Upcoming scheduled recordings sorted by starts_at ASC (next upcoming first).
  const filteredRecordings = useMemo(() => {
    const activeStates = new Set([
      'starting',
      'preparing',
      'joining',
      'waiting_admission',
      'capturing',
    ]);
    const matching = rawRecordings.filter((r) => {
      if (quickFilter === 'active') {
        return activeStates.has(r.participation);
      }
      if (quickFilter === 'scheduled') {
        return r.participation === 'scheduled';
      }
      if (quickFilter === 'completed') {
        return r.participation === 'ended' && r.processing === 'completed';
      }
      if (quickFilter === 'failed') {
        const reason = r.participation_reason;
        const samples = r.quality?.durable_sample_count || 0;
        const cleanStop =
          !reason ||
          reason === 'normal' ||
          reason === 'room_empty' ||
          reason === 'meeting_ended' ||
          reason === 'source_binding_unverified' ||
          ((reason === 'cancelled' || reason === 'deadline') && samples > 0);
        return (
          r.processing === 'failed' ||
          (r.participation === 'ended' && !cleanStop)
        );
      }
      return true;
    });

    const rankOf = (p: string): number => {
      if (activeStates.has(p)) return 0;
      if (p !== 'scheduled') return 1;
      return 2;
    };

    return [...matching].sort((a, b) => {
      const rankA = rankOf(a.participation);
      const rankB = rankOf(b.participation);
      if (rankA !== rankB) return rankA - rankB;
      const tA = new Date(a.starts_at).getTime();
      const tB = new Date(b.starts_at).getTime();
      // Scheduled meetings: soonest upcoming first; Recent/Active: newest first
      return rankA === 2 ? tA - tB : tB - tA;
    });
  }, [rawRecordings, quickFilter]);

  const activeLiveCount = useMemo(() => {
    return rawRecordings.filter((r) =>
      [
        'starting',
        'preparing',
        'joining',
        'waiting_admission',
        'capturing',
      ].includes(r.participation)
    ).length;
  }, [rawRecordings]);

  const failedRecordingsCount = useMemo(() => {
    return rawRecordings.filter(isProblemRecording).length;
  }, [rawRecordings]);

  // Calendar query (operator only) — poll when viewing Recordings or Calendar
  const calendarQuery = useQuery({
    queryKey: ['calendar', token],
    queryFn: () => fetchCalendar(token),
    enabled: authMode.kind === 'operator',
    refetchInterval:
      !selectedId && (activeNav === 'calendar' || activeNav === 'meetings')
        ? 15000
        : false,
    refetchIntervalInBackground: false,
    retry: false,
  });

  // Connected MCP clients query (operator only)
  const mcpGrantsQuery = useQuery({
    queryKey: ['mcpGrants', token],
    queryFn: () => fetchMcpGrants(token),
    enabled: authMode.kind === 'operator',
    refetchInterval: activeNav === 'mcp' ? 10000 : false,
    refetchIntervalInBackground: false,
    retry: false,
  });

  // Persistent ASR & summary glossary query (operator only)
  const glossaryQuery = useQuery({
    queryKey: ['glossary', token],
    queryFn: () => fetchGlossary(token),
    enabled: authMode.kind === 'operator',
    retry: false,
  });

  // Shared protocol summary templates query (operator only)
  const summaryTemplatesQuery = useQuery({
    queryKey: ['summaryTemplates', token, lang],
    queryFn: () => fetchSummaryTemplates(token, lang),
    enabled: authMode.kind === 'operator',
    retry: false,
  });
  const summaryTemplates = summaryTemplatesQuery.data?.templates || [];

  // Active recording detail + transcript (stop polling once recording is ended & settled)
  const activeRecordingId =
    authMode.kind === 'reader' ? authMode.recordingId : selectedId;

  const detailQuery = useQuery({
    queryKey: ['recordingDetail', token, activeRecordingId],
    queryFn: () => fetchRecordingDetail(token, activeRecordingId!),
    enabled:
      authMode.kind !== 'unauthenticated' && Boolean(activeRecordingId),
    refetchInterval: (query) => {
      const d = query.state.data;
      if (
        d &&
        d.participation === 'ended' &&
        (d.processing === 'completed' || d.processing === 'failed')
      ) {
        return false;
      }
      return 3000;
    },
    refetchIntervalInBackground: false,
    retry: false,
  });

  const isSelectedRecordingSettled =
    detailQuery.data?.participation === 'ended' &&
    (detailQuery.data?.processing === 'completed' ||
      detailQuery.data?.processing === 'failed');

  const transcriptQuery = useQuery({
    queryKey: ['transcript', token, activeRecordingId],
    queryFn: () => fetchTranscript(token, activeRecordingId!),
    enabled:
      authMode.kind !== 'unauthenticated' && Boolean(activeRecordingId),
    refetchInterval: (query) => {
      const t = query.state.data;
      if (
        isSelectedRecordingSettled &&
        t &&
        (t.processing === 'completed' || t.processing === 'failed')
      ) {
        return false;
      }
      return 3000;
    },
    refetchIntervalInBackground: false,
    retry: false,
  });

  useEffect(() => {
    if (!activeRecordingId || !isSelectedRecordingSettled) return;
    if (
      transcriptQuery.data?.processing !== detailQuery.data?.processing &&
      !transcriptQuery.isFetching
    ) {
      queryClient.invalidateQueries({
        queryKey: ['transcript', token, activeRecordingId],
      });
      if (authMode.kind === 'operator') {
        queryClient.invalidateQueries({ queryKey: ['recordings'] });
        queryClient.invalidateQueries({ queryKey: ['calendar'] });
      }
    }
    if (
      detailQuery.data?.processing === 'completed' &&
      !transcriptQuery.data?.calendar_link_synced_at &&
      !transcriptQuery.data?.calendar_link_error
    ) {
      const timer = window.setTimeout(() => {
        queryClient.invalidateQueries({
          queryKey: ['transcript', token, activeRecordingId],
        });
        if (authMode.kind === 'operator') {
          queryClient.invalidateQueries({ queryKey: ['calendar'] });
        }
      }, 2500);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [
    activeRecordingId,
    authMode.kind,
    detailQuery.data?.processing,
    isSelectedRecordingSettled,
    queryClient,
    token,
    transcriptQuery.data?.calendar_link_error,
    transcriptQuery.data?.calendar_link_synced_at,
    transcriptQuery.data?.processing,
    transcriptQuery.isFetching,
  ]);

  useEffect(() => {
    const err = detailQuery.error || transcriptQuery.error;
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      setAuthError(
        tr(
          'Ungültiger oder abgelaufener Lese-Link / API-Schlüssel.',
          'Invalid or expired read-only link / API key.'
        )
      );
      setAuthDialogOpen(true);
    }
  }, [detailQuery.error, transcriptQuery.error, tr]);

  const handleSaveToken = (nextToken: string) => {
    saveTokenToStorage(nextToken);
    setToken(nextToken);
    setAuthError(null);
    if (!nextToken.trim()) {
      setShowPasskeyPrompt(false);
      setPasskeyPromptError(null);
    }
    queryClient.invalidateQueries();
  };

  const handleReturnToAccount = () => {
    const saved = exitReaderModeToAccount();
    setToken(saved);
    setSelectedId(null);
    setActiveNav('meetings');
    setAuthError(null);
    queryClient.invalidateQueries();
  };

  const invalidateRecordingsAndCalendar = () => {
    void queryClient.invalidateQueries({ queryKey: ['recordings'] });
    void queryClient.invalidateQueries({ queryKey: ['calendar'] });
  };

  const handleOpenRecording = useCallback(
    (
      id: string,
      focus?: {
        offsetSeconds?: number | null;
        keyframeId?: string | null;
        section?: 'summary' | 'notes' | null;
      }
    ) => {
      setSelectedId(id);
      setFocusKeyframeId(focus?.keyframeId ?? null);
      setFocusTimestampSeconds(focus?.offsetSeconds ?? null);
      setFocusSection(focus?.section ?? null);
      setActiveNav('meetings');
    },
    []
  );

  const handleOpenNewModal = useCallback((tab: 'link' | 'ics' = 'link') => {
    setNewRecordingTab(tab);
    setNewRecordingOpen(true);
  }, []);

  const calendarEvents = calendarQuery.data?.events || [];
  const calendarConnections = calendarQuery.data?.connections || [];
  const calendarSyncedEvents = calendarQuery.data?.synced_events || [];
  const nowMs = Date.now();
  const upcomingSyncedCount = calendarSyncedEvents.filter(
    (ev) =>
      ev.status !== 'cancelled' &&
      !isPastCalendarSlot(ev.ends_at, nowMs)
  ).length;
  const upcomingIcsCount = calendarEvents.filter(
    (ev) =>
      ev.status !== 'cancelled' &&
      ev.status !== 'CANCELLED' &&
      !isPastCalendarSlot(ev.ends_at, nowMs)
  ).length;

  const handleCommandNavigate = useCallback((nav: NavSection) => {
    setSelectedId(null);
    setActiveNav(nav);
  }, []);

  const nonAuthErrorText = (err: unknown): string | null => {
    if (!err) return null;
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      return null;
    }
    return err instanceof Error ? err.message : String(err);
  };

  const detailLoadError = detailQuery.error || transcriptQuery.error || null;
  const localeErrorBanner = failedLocale ? (
    <div className="px-4 pt-3">
      <div className="wl-page-container">
        <Banner
          status="warning"
          container="card"
          title={tr(
            'Sprachpaket „{language}“ konnte nicht geladen werden.',
            'Could not load language pack “{language}”.',
            { language: `\u2068${getUiLanguageMeta(failedLocale).native}\u2069` }
          )}
          description={tr(
            'Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.',
            'Check your connection and try again.'
          )}
          endContent={
            <Button
              variant="secondary"
              size="sm"
              label={tr('Erneut laden', 'Retry')}
              onClick={retryFailedLocale}
            />
          }
          isDismissable
          onDismiss={dismissLocaleError}
        />
      </div>
    </div>
  ) : null;
  const offlineBanner = !isOnline ? (
    <div className="px-4 pt-3">
      <div className="wl-page-container">
        <Banner
          status="warning"
          container="card"
          title={tr(
            'Keine Internetverbindung — Live-Aktualisierungen werden automatisch fortgesetzt, sobald die Verbindung wiederhergestellt ist.',
            'Offline — live updates will resume automatically once your connection is restored.'
          )}
        />
      </div>
    </div>
  ) : null;

  const handlePasswordlessAuth = useCallback(
    (result: PasswordlessAuthResult) => {
      setAuthError(null);
      setToken(result.token);
      queryClient.invalidateQueries();
      maybePromptPasskeyUpgrade(result.has_passkeys);
    },
    [maybePromptPasskeyUpgrade, queryClient]
  );

  const handlePromptSavePasskey = useCallback(async () => {
    if (!token || passkeyPromptBusyRef.current) return;
    passkeyPromptBusyRef.current = true;
    setPasskeyPromptBusy(true);
    setPasskeyPromptError(null);
    try {
      await registerPasskey(token);
      setShowPasskeyPrompt(false);
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === 'NotAllowedError') {
        setPasskeyPromptError(
          tr(
            'Passkey-Abfrage abgebrochen oder abgelaufen. Bitte erneut versuchen.',
            'Passkey prompt was cancelled or timed out. Please try again.'
          )
        );
      } else if (name !== 'AbortError') {
        setPasskeyPromptError(
          err instanceof Error
            ? err.message
            : tr('Passkey konnte nicht gespeichert werden.', 'Could not save passkey.')
        );
      }
    } finally {
      passkeyPromptBusyRef.current = false;
      setPasskeyPromptBusy(false);
    }
  }, [token, tr]);

  const isFirstRunOnboardingActive =
    activeNav === 'meetings' &&
    !selectedId &&
    !recordingsQuery.isLoading &&
    rawRecordings.length === 0 &&
    !onboardingDismissed;

  const passkeyUpgradeBanner =
    showPasskeyPrompt &&
    !isFirstRunOnboardingActive &&
    authMode.kind === 'operator' &&
    authMode.user ? (
      <div className="px-4 pt-3 wl-auth-surface" data-testid="passkey-upgrade-banner">
        <div className="wl-page-container">
          <section
            role={passkeyPromptError ? 'alert' : 'status'}
            aria-live="polite"
            className="rounded-xl border border-[var(--color-border)] bg-[var(--color-background-surface)] px-4 py-3"
          >
            <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
              <HStack gap={2} vAlign="start" className="min-w-0 flex-1">
                <Fingerprint className="mt-0.5 h-4 w-4 shrink-0 wl-text-accent" />
                <VStack gap={0.5} className="min-w-0">
                  <Text type="supporting" weight="semibold" color="primary">
                    {passkeyPromptError ||
                      tr(
                        'Nächstes Mal ohne E-Mail anmelden?',
                        'Sign in next time without email?'
                      )}
                  </Text>
                  <Text type="supporting" color="secondary">
                    {tr(
                      'Speichern Sie einen Passkey für 1-Klick-Anmeldung (Touch ID, Face ID, Windows Hello oder Sicherheitsschlüssel) — bleibt lokal auf Ihrem Gerät.',
                      'Save a passkey for one-click sign-in (Touch ID, Face ID, Windows Hello, or security key) — stays local to your device.'
                    )}
                  </Text>
                </VStack>
              </HStack>

              <HStack gap={1.5} vAlign="center">
                <Button
                  variant="primary"
                  size="sm"
                  isLoading={passkeyPromptBusy}
                  isDisabled={passkeyPromptBusy}
                  label={
                    passkeyPromptBusy
                      ? tr('Wird gespeichert…', 'Saving…')
                      : tr('Passkey speichern', 'Save passkey')
                  }
                  onClick={() => void handlePromptSavePasskey()}
                />
                <button
                  type="button"
                  data-testid="passkey-upgrade-dismiss"
                  aria-label={tr('Hinweis schließen', 'Dismiss notice')}
                  title={tr(
                    'Später jederzeit unter Konto & Zugang einrichtbar',
                    'Can be added later anytime under Account & Access'
                  )}
                  onClick={() => {
                    localStorage.setItem('meet_passkey_prompt_dismissed', '1');
                    setShowPasskeyPrompt(false);
                  }}
                  className="wl-auth-icon-btn inline-flex h-8 w-8 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-background-muted)] hover:text-[var(--color-text-primary)] cursor-pointer transition-colors"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </HStack>
            </HStack>
          </section>
        </div>
      </div>
    ) : null;

  // Reader or unauthenticated top-bar shell
  if (authMode.kind === 'unauthenticated' || authMode.kind === 'reader') {
    return (
      <AppShell
        variant="surface"
        height="fill"
        contentPadding={0}
        topNav={
          <ReaderTopBar
            healthy={Boolean(healthQuery.data) && isOnline}
            authMode={authMode}
            hasSavedAccount={hasSavedAccount}
            onReturnToAccount={handleReturnToAccount}
            onOpenAuthDialog={() => setAuthDialogOpen(true)}
          />
        }
      >
        <div id="main-content" tabIndex={-1} className="h-full outline-none">
          {offlineBanner}
          {localeErrorBanner}
        <UiErrorBoundary resetKey={`top:${authMode.kind}:${activeRecordingId || 'landing'}`}>
          {authMode.kind === 'unauthenticated' ? (
            <Suspense fallback={<WorkspaceFallback />}>
              <WelcomeLandingView
                healthy={Boolean(healthQuery.data) && isOnline}
                authError={authError}
                onConnectToken={handleSaveToken}
                onPasswordlessAuth={handlePasswordlessAuth}
                onStartOidcLogin={handleStartOidcLogin}
                onOpenAuthDialog={() => setAuthDialogOpen(true)}
              />
            </Suspense>
          ) : (
            <MeetingDetailView
              authMode={authMode}
              recording={detailQuery.data || null}
              transcript={transcriptQuery.data || null}
              isLoading={detailQuery.isLoading || transcriptQuery.isLoading}
              loadError={detailLoadError}
              onDeleted={() => {}}
            />
          )}
        </UiErrorBoundary>
        </div>

        {authDialogOpen && (
          <Suspense fallback={null}>
            <AuthGateDialog
              open={authDialogOpen}
              onOpenChange={setAuthDialogOpen}
              currentToken={token}
              authMode={authMode}
              authError={authError}
              onSaveToken={handleSaveToken}
              onPasswordlessAuth={handlePasswordlessAuth}
              onStartOidcLogin={handleStartOidcLogin}
            />
          </Suspense>
        )}
      </AppShell>
    );
  }

  // Operator full workspace shell with Astryx SideNav + Layout
  return (
    <AppShell
      variant="surface"
      height="fill"
      contentPadding={0}
      sideNav={
        <HeaderBar
          healthy={Boolean(healthQuery.data) && isOnline}
          authMode={authMode}
          hasSavedAccount={hasSavedAccount}
          onReturnToAccount={handleReturnToAccount}
          activeNav={activeNav}
          hasSelectedRecording={Boolean(selectedId)}
          onChangeNav={(nav) => {
            setSelectedId(null);
            setActiveNav(nav);
          }}
          recordingsCount={rawRecordings.length}
          activeLiveCount={activeLiveCount}
          calendarCount={
            calendarSyncedEvents.length > 0 || calendarConnections.length > 0
              ? upcomingSyncedCount
              : upcomingIcsCount
          }
          calendarConnectedCount={calendarConnections.length}
          glossaryCount={glossaryQuery.data?.effective_count || 0}
          glossaryTooltip={
            glossaryQuery.data
              ? glossaryQuery.data.has_personal_scope
                ? tr('{personal} persönlich · {team} Team', '{personal} personal · {team} team', {
                    personal: glossaryQuery.data.personal_entries?.length || 0,
                    team: glossaryQuery.data.global_entries?.length || 0,
                  })
                : tr('{count} Team-Begriffe', '{count} team terms', {
                    count: glossaryQuery.data.global_entries?.length || 0,
                  })
              : undefined
          }
          templatesCount={summaryTemplates.length}
          mcpGrantCount={mcpGrantsQuery.data?.grants.length || 0}
          onOpenNewRecording={() => handleOpenNewModal('link')}
          onOpenAuthDialog={() => setAuthDialogOpen(true)}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        />
      }
    >
      <div id="main-content" tabIndex={-1} className="h-full outline-none">
        {offlineBanner}
        {localeErrorBanner}
        {passkeyUpgradeBanner}
      <UiErrorBoundary
        resetKey={`${activeNav}:${selectedId || 'list'}`}
        onResetView={() => {
          setSelectedId(null);
          setActiveNav('meetings');
        }}
      >
        <Suspense fallback={<WorkspaceFallback />}>
          {activeNav === 'calendar' ? (
            <CalendarWorkspace
              token={token}
              events={calendarEvents}
              connections={calendarConnections}
              syncedEvents={calendarSyncedEvents}
              summaryTemplates={summaryTemplates}
              loadError={nonAuthErrorText(calendarQuery.error)}
              onSelectRecording={handleOpenRecording}
              onOpenImportModal={() => handleOpenNewModal('ics')}
            />
          ) : activeNav === 'glossary' ? (
            <GlossaryWorkspace
              token={token}
              glossary={glossaryQuery.data || null}
              isLoading={glossaryQuery.isLoading}
              loadError={nonAuthErrorText(glossaryQuery.error)}
              onRefresh={() => {
                queryClient.invalidateQueries({ queryKey: ['glossary'] });
                queryClient.invalidateQueries({ queryKey: ['transcript'] });
              }}
            />
          ) : activeNav === 'templates' ? (
            <TemplatesWorkspace
              token={token}
              templates={summaryTemplates}
              recordings={rawRecordings}
              isLoading={summaryTemplatesQuery.isLoading}
              loadError={nonAuthErrorText(summaryTemplatesQuery.error)}
              onRefresh={() => {
                queryClient.invalidateQueries({
                  queryKey: ['summaryTemplates'],
                });
                queryClient.invalidateQueries({ queryKey: ['calendar'] });
                queryClient.invalidateQueries({ queryKey: ['transcript'] });
              }}
            />
          ) : activeNav === 'mcp' ? (
            <McpWorkspace
              token={token}
              endpoint={mcpGrantsQuery.data?.endpoint}
              grants={mcpGrantsQuery.data?.grants || []}
              isLoading={mcpGrantsQuery.isLoading}
              loadError={nonAuthErrorText(mcpGrantsQuery.error)}
              onRefresh={() =>
                queryClient.invalidateQueries({ queryKey: ['mcpGrants'] })
              }
            />
          ) : activeNav === 'system' ? (
            <SystemView
              healthy={Boolean(healthQuery.data) && isOnline}
              authMode={authMode}
              recordings={rawRecordings}
              onOpenAuthDialog={() => setAuthDialogOpen(true)}
              onSelectRecording={handleOpenRecording}
            />
          ) : selectedId ? (
            <MeetingDetailView
              authMode={authMode}
              recording={detailQuery.data || null}
              transcript={transcriptQuery.data || null}
              calendarConnections={calendarConnections}
              summaryTemplates={summaryTemplates}
              focusKeyframeId={focusKeyframeId}
              focusTimestampSeconds={focusTimestampSeconds}
              focusSection={focusSection}
              isLoading={detailQuery.isLoading || transcriptQuery.isLoading}
              loadError={detailLoadError}
              onBackToOverview={() => {
                setSelectedId(null);
                setFocusKeyframeId(null);
                setFocusTimestampSeconds(null);
                setFocusSection(null);
                setActiveNav('meetings');
              }}
              onOpenCalendar={() => {
                setSelectedId(null);
                setFocusKeyframeId(null);
                setFocusTimestampSeconds(null);
                setFocusSection(null);
                setActiveNav('calendar');
              }}
              onOpenGlossary={() => {
                setSelectedId(null);
                setFocusKeyframeId(null);
                setFocusTimestampSeconds(null);
                setFocusSection(null);
                setActiveNav('glossary');
              }}
              onDeleted={() => {
                setSelectedId(null);
                setFocusKeyframeId(null);
                setFocusTimestampSeconds(null);
                setFocusSection(null);
              }}
            />
          ) : (
            <RecordingSidebar
              token={token}
              recordings={filteredRecordings}
              totalRecordingsCount={rawRecordings.length}
              failedRecordingsCount={failedRecordingsCount}
              hasMoreRecordings={Boolean(effectiveNextCursor)}
              isLoadingMoreRecordings={loadingMoreRecordings}
              loadMoreError={loadMoreError}
              onLoadMoreRecordings={handleLoadMoreRecordings}
              loadError={nonAuthErrorText(recordingsQuery.error)}
              onRetry={() =>
                queryClient.invalidateQueries({ queryKey: ['recordings'] })
              }
              calendarConnections={calendarConnections}
              calendarSyncedEvents={calendarSyncedEvents}
              selectedId={selectedId}
              onSelectRecording={handleOpenRecording}
              providerFilter={providerFilter}
              onProviderFilterChange={setProviderFilter}
              quickFilter={quickFilter}
              onQuickFilterChange={setQuickFilter}
              titleSearch={titleSearch}
              onTitleSearchChange={setTitleSearch}
              onOpenNewRecording={() => handleOpenNewModal('link')}
              onOpenIcsImport={() => handleOpenNewModal('ics')}
              onNavigateCalendar={() => {
                setSelectedId(null);
                setActiveNav('calendar');
              }}
              onCreatedRecording={(id) => {
                invalidateRecordingsAndCalendar();
                handleOpenRecording(id);
              }}
              isLoading={recordingsQuery.isLoading}
            />
          )}
        </Suspense>
      </UiErrorBoundary>
      </div>

      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPaletteModal
            isOpen={commandPaletteOpen}
            onOpenChange={setCommandPaletteOpen}
            recordings={rawRecordings}
            mode={mode}
            onSetMode={setMode}
            onOpenNewModal={handleOpenNewModal}
            onOpenRecording={handleOpenRecording}
            onNavigate={handleCommandNavigate}
          />
        </Suspense>
      )}

      {newRecordingOpen && (
        <Suspense fallback={null}>
          <NewRecordingDialog
            open={newRecordingOpen}
            onOpenChange={setNewRecordingOpen}
            token={token}
            initialTab={newRecordingTab}
            summaryTemplates={summaryTemplates}
            onCreatedRecording={(id) => {
              invalidateRecordingsAndCalendar();
              handleOpenRecording(id);
            }}
            onImportedCalendar={(recId) => {
              invalidateRecordingsAndCalendar();
              if (recId) {
                handleOpenRecording(recId);
              } else {
                setActiveNav('calendar');
              }
            }}
          />
        </Suspense>
      )}

      {authDialogOpen && (
        <Suspense fallback={null}>
          <AuthGateDialog
            open={authDialogOpen}
            onOpenChange={setAuthDialogOpen}
            currentToken={token}
            authMode={authMode}
            authError={authError}
            onSaveToken={handleSaveToken}
            onPasswordlessAuth={handlePasswordlessAuth}
            onPasskeyRegistered={() => setShowPasskeyPrompt(false)}
            onStartOidcLogin={handleStartOidcLogin}
          />
        </Suspense>
      )}
    </AppShell>
  );
}
