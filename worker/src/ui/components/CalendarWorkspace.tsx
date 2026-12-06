import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Calendar,
  CalendarPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  History,
  Mail,
  RefreshCw,
  Repeat,
} from 'lucide-react';
import { Layout, LayoutContent, LayoutHeader } from '@astryxdesign/core/Layout';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Token } from '@astryxdesign/core/Token';
import { Banner } from '@astryxdesign/core/Banner';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import {
  Table,
  pixel,
  proportional,
  type TableColumn,
} from '@astryxdesign/core/Table';
import {
  PROVIDER_LABELS,
  disconnectCalendarConnection,
  getFailureReasons,
  getInstanceInfo,
  startCalendarOAuthConnect,
  syncCalendarConnection,
  toggleCalendarSyncedEvent,
  updateCalendarConnection,
  updateCalendarEventTemplate,
} from '../api';
import { formatMeetingSlot, useI18n } from '../i18n';
import type {
  CalendarConnectionInfo,
  CalendarEvent,
  CalendarSyncedEventInfo,
  SummaryTemplateItem,
} from '../types';
import { CalendarConnectionCard } from './CalendarConnectionCard';
import {
  formatCalendarSkipReasonLabel,
  isPastCalendarSlot,
  PreviousSeriesContextCard,
  SeriesToggleScopePrompt,
  usePreviousSeriesContext,
} from './CalendarSeriesContext';
import { ProviderBadge, ProviderIcon, StatusIndicator } from './ui/primitives';

export interface CalendarWorkspaceProps {
  token: string;
  events: CalendarEvent[];
  connections: CalendarConnectionInfo[];
  syncedEvents: CalendarSyncedEventInfo[];
  summaryTemplates?: SummaryTemplateItem[];
  loadError?: string | null;
  onRefreshCalendar: () => void;
  onSelectRecording: (recordingId: string) => void;
  onOpenImportModal: () => void;
}

const CALENDAR_STATUS_LABELS_DE: Record<string, string> = {
  accepted: 'Eingeplant',
  CONFIRMED: 'Bestätigt',
  confirmed: 'Bestätigt',
  cancelled: 'Abgesagt',
  CANCELLED: 'Abgesagt',
  rejected: 'Abgelehnt',
  ignored: 'Ignoriert',
};

const CALENDAR_STATUS_LABELS_EN: Record<string, string> = {
  accepted: 'Scheduled',
  CONFIRMED: 'Confirmed',
  confirmed: 'Confirmed',
  cancelled: 'Cancelled',
  CANCELLED: 'Cancelled',
  rejected: 'Rejected',
  ignored: 'Ignored',
};

type SyncedEventRow = CalendarSyncedEventInfo & Record<string, unknown>;
type IcsEventRow = CalendarEvent & { _rowKey: string } & Record<string, unknown>;

const CALENDAR_SLOT_OPTIONS = {
  includeYesterday: true,
  includeYearIfDifferent: true,
} as const;

export function CalendarWorkspace({
  token,
  events,
  connections,
  syncedEvents,
  summaryTemplates = [],
  loadError = null,
  onRefreshCalendar,
  onSelectRecording,
  onOpenImportModal,
}: CalendarWorkspaceProps) {
  const { lang, tr } = useI18n();
  const instance = getInstanceInfo();
  const failureReasons = getFailureReasons(lang);
  const [copiedMail, setCopiedMail] = useState(false);
  const [copiedProtocolId, setCopiedProtocolId] = useState<string | null>(null);
  const [oauthBusy, setOauthBusy] = useState<string | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [pendingSeriesToggle, setPendingSeriesToggle] = useState<{
    ev: CalendarSyncedEventInfo;
    enabled: boolean;
  } | null>(null);
  const seriesPromptRef = useRef<HTMLElement | null>(null);
  const prevSeries = usePreviousSeriesContext(token);
  const [showPastSynced, setShowPastSynced] = useState(false);
  const [showPastIcs, setShowPastIcs] = useState(false);
  const nowMs = Date.now();

  useEffect(() => {
    if (!pendingSeriesToggle) return;
    seriesPromptRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPendingSeriesToggle(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingSeriesToggle]);

  const upcomingSyncedEvents = syncedEvents
    .filter((ev) => !isPastCalendarSlot(ev.ends_at, nowMs))
    .sort((a, b) => {
      const aCancelled = a.status === 'cancelled' ? 1 : 0;
      const bCancelled = b.status === 'cancelled' ? 1 : 0;
      if (aCancelled !== bCancelled) return aCancelled - bCancelled;
      return new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime();
    });
  const activeUpcomingSyncedCount = upcomingSyncedEvents.filter(
    (ev) => ev.status !== 'cancelled'
  ).length;
  const pastSyncedEvents = syncedEvents
    .filter((ev) => isPastCalendarSlot(ev.ends_at, nowMs))
    .sort(
      (a, b) =>
        new Date(b.starts_at).getTime() - new Date(a.starts_at).getTime()
    );

  const calOAuth = instance.calendarOAuth;
  const googleConn = connections.find((c) => c.provider === 'google') || null;
  const microsoftConn =
    connections.find((c) => c.provider === 'microsoft') || null;
  const hasMultipleConnections = Boolean(googleConn && microsoftConn);
  const statusMap: Record<string, string> = Object.fromEntries(
    Object.keys(CALENDAR_STATUS_LABELS_EN).map((key) => [
      key,
      tr(CALENDAR_STATUS_LABELS_DE[key] || CALENDAR_STATUS_LABELS_EN[key], CALENDAR_STATUS_LABELS_EN[key]),
    ])
  );

  const handleCopyMail = async () => {
    if (!instance.botEmail || !navigator.clipboard) return;
    await navigator.clipboard.writeText(instance.botEmail).catch(() => {});
    setCopiedMail(true);
    setTimeout(() => setCopiedMail(false), 1800);
  };

  const handleConnectOAuth = async (provider: 'google' | 'microsoft') => {
    setOauthError(null);
    setOauthBusy(`connect-${provider}`);
    try {
      await startCalendarOAuthConnect(provider);
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err));
      setOauthBusy(null);
    }
  };

  const handleSyncConnection = async (connectionId: string) => {
    setOauthError(null);
    setPendingSeriesToggle(null);
    prevSeries.resetCache();
    setOauthBusy(`sync-${connectionId}`);
    try {
      await syncCalendarConnection(token, connectionId);
      onRefreshCalendar();
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthBusy(null);
    }
  };

  const handleDisconnectConnection = async (connectionId: string) => {
    setOauthError(null);
    setPendingSeriesToggle(null);
    prevSeries.resetCache();
    setOauthBusy(`disconnect-${connectionId}`);
    try {
      await disconnectCalendarConnection(token, connectionId);
      onRefreshCalendar();
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthBusy(null);
    }
  };

  const handleUpdateConnectionSetting = async (
    conn: CalendarConnectionInfo,
    patch: { skip_private_events?: boolean; skip_one_on_one?: boolean }
  ) => {
    setOauthError(null);
    setPendingSeriesToggle(null);
    const busyKey =
      patch.skip_private_events !== undefined
        ? `settings-${conn.id}-private`
        : `settings-${conn.id}-1on1`;
    setOauthBusy(busyKey);
    try {
      await updateCalendarConnection(token, conn.id, patch);
      onRefreshCalendar();
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthBusy(null);
    }
  };

  const handleToggleSyncedEvent = async (
    ev: CalendarSyncedEventInfo,
    enabled: boolean,
    explicitScope?: 'event' | 'series'
  ) => {
    if (ev.series_id && !explicitScope) {
      setOauthError(null);
      prevSeries.close();
      if (pendingSeriesToggle?.ev.id === ev.id && enabled === ev.auto_record) {
        setPendingSeriesToggle(null);
        return;
      }
      setPendingSeriesToggle({ ev, enabled });
      return;
    }
    setOauthError(null);
    setPendingSeriesToggle(null);
    setOauthBusy(`toggle-${ev.id}`);
    try {
      await toggleCalendarSyncedEvent(
        token,
        ev.id,
        enabled,
        explicitScope ?? 'event'
      );
      onRefreshCalendar();
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthBusy(null);
    }
  };

  const handleUpdateSeriesTemplate = async (
    ev: CalendarSyncedEventInfo,
    nextVal: string
  ) => {
    setOauthError(null);
    setOauthBusy(`tpl-${ev.id}`);
    try {
      await updateCalendarEventTemplate(
        token,
        ev.id,
        nextVal === '__auto__' ? null : nextVal,
        ev.series_id ? 'series' : 'event'
      );
      onRefreshCalendar();
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthBusy(null);
    }
  };

  const formatSkipReasonLabel = (
    ev: CalendarSyncedEventInfo
  ): string | null => formatCalendarSkipReasonLabel(ev, lang);

  const syncedColumns: TableColumn<SyncedEventRow>[] = [
    {
      key: 'auto_record',
      header: tr('Aufnahme', 'Record'),
      width: pixel(115),
      renderCell: (ev) => {
        if (ev.status === 'cancelled') {
          return (
            <StatusIndicator
              variant="error"
              weight="medium"
              label={tr('Abgesagt', 'Cancelled')}
            />
          );
        }
        if (isPastCalendarSlot(ev.ends_at, nowMs)) {
          return ev.recording_id ? (
            <StatusIndicator
              variant="success"
              weight="medium"
              label={tr('Erfasst', 'Recorded')}
            />
          ) : (
            <StatusIndicator
              variant="neutral"
              weight="normal"
              label={tr('Beendet', 'Ended')}
            />
          );
        }
        const toggleBusy = oauthBusy === `toggle-${ev.id}`;
        const effectiveValue =
          pendingSeriesToggle?.ev.id === ev.id
            ? pendingSeriesToggle.enabled
            : ev.auto_record;
        return (
          <Switch
            size="sm"
            value={effectiveValue}
            isLoading={toggleBusy}
            isDisabled={oauthBusy !== null}
            label={effectiveValue ? tr('An', 'On') : tr('Aus', 'Off')}
            onChange={(checked) => handleToggleSyncedEvent(ev, checked)}
          />
        );
      },
    },
    {
      key: 'title',
      header: tr('Termin', 'Meeting'),
      width: proportional(3.8, { minWidth: 320 }),
      renderCell: (ev) => {
        const skipLabel = formatSkipReasonLabel(ev);
        const canShowPrevious = Boolean(
          ev.series_id &&
            ev.status !== 'cancelled' &&
            !isPastCalendarSlot(ev.ends_at, nowMs)
        );
        const roleLabel = ev.is_self_organized
          ? tr('Organisator', 'Organizer')
          : tr('Gast', 'Attendee');
        return (
          <VStack gap={0.5} className="min-w-0">
            <HStack gap={2} vAlign="center" wrap="nowrap">
              <span
                className="shrink-0 inline-flex items-center"
                title={
                  PROVIDER_LABELS[ev.meeting_provider] || ev.meeting_provider
                }
              >
                <ProviderIcon provider={ev.meeting_provider} size={15} />
              </span>
              <div dir="auto" className="min-w-0 flex-1 wl-break-anywhere">
                <Text
                  type="body"
                  weight="semibold"
                  color="primary"
                  maxLines={1}
                >
                  {ev.title || tr('Kalendertermin', 'Calendar event')}
                </Text>
              </div>
              {ev.series_id && (
                <span
                  className="shrink-0 text-[var(--color-text-secondary)]"
                  title={tr('Terminserie', 'Recurring series')}
                >
                  <Repeat className="h-3.5 w-3.5" />
                </span>
              )}
              {skipLabel && (
                <span className="shrink-0">
                  <Token size="sm" color="gray" label={skipLabel} />
                </span>
              )}
              {hasMultipleConnections && (
                <span className="shrink-0">
                  <Token
                    size="sm"
                    color="gray"
                    label={ev.calendar_provider === 'google' ? 'Google' : 'M365'}
                  />
                </span>
              )}
            </HStack>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <Text type="supporting" color="secondary">
                {roleLabel}
              </Text>
              {canShowPrevious && (
                <div
                  className="flex items-center"
                  data-testid={`previous-context-btn-${ev.id}`}
                >
                  <Button
                    variant={
                      prevSeries.openEvent?.id === ev.id ? 'secondary' : 'ghost'
                    }
                    size="sm"
                    icon={<History className="h-3.5 w-3.5" />}
                    label={tr('Letzte Sitzung', 'Last session')}
                    onClick={() => {
                      setPendingSeriesToggle(null);
                      prevSeries.toggleEvent(ev);
                    }}
                  />
                </div>
              )}
            </HStack>
          </VStack>
        );
      },
    },
    {
      key: 'starts_at',
      header: tr('Zeitfenster', 'Time'),
      width: pixel(165),
      renderCell: (ev) => (
        <Text type="supporting" color="secondary" hasTabularNumbers>
          {formatMeetingSlot(ev.starts_at, ev.ends_at, lang, CALENDAR_SLOT_OPTIONS)}
        </Text>
      ),
    },
    ...(summaryTemplates.length > 0
      ? [
          {
            key: 'template_id',
            header: tr('Vorlage', 'Template'),
            width: pixel(195),
            renderCell: (ev: SyncedEventRow) => {
              if (
                !ev.series_id ||
                ev.status === 'cancelled' ||
                isPastCalendarSlot(ev.ends_at, nowMs)
              ) {
                return (
                  <Text type="supporting" color="secondary">
                    –
                  </Text>
                );
              }
              return (
                <div
                  className="w-44 max-w-full"
                  data-testid={`series-template-selector-${ev.id}`}
                >
                  <Selector
                    size="sm"
                    label={tr('Serien-Vorlage', 'Series template')}
                    isLabelHidden
                    isDisabled={oauthBusy !== null}
                    value={
                      ev.template_id &&
                      summaryTemplates.some((tpl) => tpl.id === ev.template_id)
                        ? ev.template_id
                        : '__auto__'
                    }
                    onChange={(val) => handleUpdateSeriesTemplate(ev, val)}
                    options={[
                      {
                        value: '__auto__',
                        label: tr('Auto / Standard', 'Auto / Default'),
                      },
                      ...summaryTemplates.map((tpl) => ({
                        value: tpl.id,
                        label: tpl.name,
                      })),
                    ]}
                  />
                </div>
              );
            },
          } satisfies TableColumn<SyncedEventRow>,
        ]
      : []),
    {
      key: 'recording_id',
      header: tr('Protokoll', 'Protocol'),
      width: pixel(155),
      align: 'end',
      renderCell: (ev) => {
        if (!ev.recording_id) {
          return (
            <Text type="supporting" color="secondary">
              {ev.auto_record ? tr('Eingeplant', 'Scheduled') : '–'}
            </Text>
          );
        }
        const isCompleted = ev.recording_processing === 'completed';
        return (
          <HStack gap={1} vAlign="center" justify="end" wrap="nowrap">
            {isCompleted && ev.protocol_url && (
              <IconButton
                variant="ghost"
                size="sm"
                label={
                  copiedProtocolId === ev.id
                    ? tr('Kopiert', 'Copied')
                    : tr('Protokoll-Link kopieren', 'Copy protocol link')
                }
                tooltip={
                  copiedProtocolId === ev.id
                    ? tr('Kopiert!', 'Copied!')
                    : tr('Protokoll-Link kopieren', 'Copy protocol link')
                }
                icon={
                  copiedProtocolId === ev.id ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )
                }
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(ev.protocol_url!);
                    setCopiedProtocolId(ev.id);
                    setTimeout(() => setCopiedProtocolId(null), 2000);
                  } catch {
                    // ignore clipboard errors
                  }
                }}
              />
            )}
            <span className="shrink-0">
              <Button
                variant={isCompleted ? 'secondary' : 'ghost'}
                size="sm"
                label={tr('Öffnen', 'Open')}
                endContent={<ArrowRight className="h-3.5 w-3.5" />}
                onClick={() => onSelectRecording(ev.recording_id!)}
              />
            </span>
          </HStack>
        );
      },
    },
  ];

  const icsRows: IcsEventRow[] = events.map((ev, idx) => ({
    ...ev,
    _rowKey: `${ev.uid}-${ev.recurrence_id}-${idx}`,
  }));
  const upcomingIcsRows = icsRows
    .filter((ev) => !isPastCalendarSlot(ev.ends_at, nowMs))
    .sort((a, b) => {
      const aCancelled =
        a.status === 'cancelled' || a.status === 'CANCELLED' ? 1 : 0;
      const bCancelled =
        b.status === 'cancelled' || b.status === 'CANCELLED' ? 1 : 0;
      if (aCancelled !== bCancelled) return aCancelled - bCancelled;
      const aMs = a.starts_at
        ? new Date(a.starts_at).getTime()
        : Number.MAX_SAFE_INTEGER;
      const bMs = b.starts_at
        ? new Date(b.starts_at).getTime()
        : Number.MAX_SAFE_INTEGER;
      return aMs - bMs;
    });
  const activeUpcomingIcsCount = upcomingIcsRows.filter(
    (ev) => ev.status !== 'cancelled' && ev.status !== 'CANCELLED'
  ).length;
  const pastIcsRows = icsRows
    .filter((ev) => isPastCalendarSlot(ev.ends_at, nowMs))
    .sort((a, b) => {
      const aMs = a.starts_at ? new Date(a.starts_at).getTime() : 0;
      const bMs = b.starts_at ? new Date(b.starts_at).getTime() : 0;
      return bMs - aMs;
    });

  const icsColumns: TableColumn<IcsEventRow>[] = [
    {
      key: 'status',
      header: 'Status',
      width: pixel(150),
      renderCell: (ev) => {
        const isAccepted =
          ev.status === 'accepted' ||
          ev.status === 'CONFIRMED' ||
          ev.status === 'confirmed';
        const statusLabel = statusMap[ev.status] || ev.status;
        const reasonText =
          ev.reason && failureReasons[ev.reason]
            ? failureReasons[ev.reason]
            : ev.reason;
        return (
          <VStack gap={0.5} hAlign="start">
            <StatusIndicator
              variant={isAccepted ? 'success' : 'error'}
              weight="medium"
              label={statusLabel}
            />
            {reasonText && (
              <Text type="supporting" color="secondary" maxLines={1}>
                {reasonText}
              </Text>
            )}
          </VStack>
        );
      },
    },
    {
      key: 'title',
      header: tr('Termin', 'Meeting'),
      width: proportional(2.8, { minWidth: 240 }),
      renderCell: (ev) => (
        <HStack gap={2} vAlign="center" wrap="nowrap">
          {ev.provider && <ProviderBadge provider={ev.provider} />}
          <Text type="body" weight="semibold" color="primary" maxLines={1}>
            {ev.title || tr('Kalendertermin', 'Calendar event')}
          </Text>
        </HStack>
      ),
    },
    {
      key: 'organizer',
      header: tr('Organisator', 'Organizer'),
      width: proportional(1.2, { minWidth: 150 }),
      renderCell: (ev) => (
        <Text type="supporting" color="secondary" maxLines={1}>
          {ev.organizer || '–'}
        </Text>
      ),
    },
    {
      key: 'starts_at',
      header: tr('Zeitfenster', 'Time'),
      width: pixel(185),
      renderCell: (ev) => (
        <Text type="supporting" color="secondary" hasTabularNumbers>
          {formatMeetingSlot(ev.starts_at, ev.ends_at, lang, CALENDAR_SLOT_OPTIONS)}
        </Text>
      ),
    },
    {
      key: 'recording_id',
      header: tr('Protokoll', 'Protocol'),
      width: pixel(135),
      align: 'end',
      renderCell: (ev) => {
        const recId =
          ev.recording_id ||
          (ev.recording_ids && ev.recording_ids[0]) ||
          null;
        return recId ? (
          <Button
            variant="ghost"
            size="sm"
            label={tr('Öffnen', 'Open')}
            endContent={<ArrowRight className="h-3.5 w-3.5" />}
            onClick={() => onSelectRecording(recId)}
          />
        ) : (
          <Text type="supporting" color="secondary">
            –
          </Text>
        );
      },
    },
  ];

  const renderConnectionCard = (
    provider: 'google' | 'microsoft',
    titleLabel: string,
    conn: CalendarConnectionInfo | null,
    enabled: boolean | undefined
  ) => {
    const needsWriteUpgrade =
      conn != null &&
      syncedEvents.some(
        (ev) =>
          ev.connection_id === conn.id &&
          !ev.calendar_link_synced_at &&
          ev.calendar_link_error === 'insufficient_calendar_write_scope'
      );
    return (
      <CalendarConnectionCard
        provider={provider}
        titleLabel={titleLabel}
        conn={conn ?? undefined}
        enabled={enabled}
        needsWriteUpgrade={needsWriteUpgrade}
        oauthBusy={oauthBusy}
        onConnect={handleConnectOAuth}
        onSync={handleSyncConnection}
        onDisconnect={handleDisconnectConnection}
        onUpdateSetting={handleUpdateConnectionSetting}
      />
    );
  };

  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader hasDivider>
          <div className="wl-page-container">
            <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
              <Heading level={1}>{tr('Kalender', 'Calendar')}</Heading>

              <HStack gap={2} vAlign="center" wrap="wrap">
                {instance.botEmail && (
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={
                      copiedMail ? (
                        <Check className="h-3.5 w-3.5" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )
                    }
                    label={
                      copiedMail
                        ? tr('Kopiert', 'Copied')
                        : `${tr('Per E-Mail einladen:', 'Invite via email:')} ${instance.botEmail}`
                    }
                    onClick={handleCopyMail}
                  />
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<CalendarPlus className="h-3.5 w-3.5" />}
                  label={tr('.ics importieren', 'Import .ics')}
                  onClick={onOpenImportModal}
                />
              </HStack>
            </HStack>
          </div>
        </LayoutHeader>
      }
      content={
        <LayoutContent>
          <div className="wl-page-container">
            <VStack gap={6} id="calendar-details">
              {(oauthError || loadError) && (
                <Banner
                  status="error"
                  container="card"
                  title={oauthError || loadError || ''}
                  isDismissable={Boolean(oauthError)}
                  onDismiss={oauthError ? () => setOauthError(null) : undefined}
                  endContent={
                    loadError ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<RefreshCw className="h-3.5 w-3.5" />}
                        label={tr('Erneut laden', 'Retry')}
                        onClick={onRefreshCalendar}
                      />
                    ) : undefined
                  }
                />
              )}

              <VStack gap={3}>
                <Heading level={2}>
                  {tr('Verbundene Konten', 'Connected Accounts')}
                </Heading>
                <div
                  id="calendar-oauth-panel"
                  className="grid grid-cols-1 gap-4 md:grid-cols-2 items-start"
                >
                  {renderConnectionCard(
                    'google',
                    'Google Calendar',
                    googleConn,
                    calOAuth?.googleEnabled
                  )}
                  {renderConnectionCard(
                    'microsoft',
                    'Microsoft 365',
                    microsoftConn,
                    calOAuth?.microsoftEnabled
                  )}
                </div>
              </VStack>

              {(syncedEvents.length > 0 || googleConn || microsoftConn) && (
                <VStack gap={3} id="calendar-synced-events">
                  <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
                    <HStack gap={2} vAlign="center">
                      <Heading level={2}>
                        {tr('Anstehende Termine', 'Upcoming Meetings')}
                      </Heading>
                      <Token
                        size="sm"
                        color="gray"
                        label={String(activeUpcomingSyncedCount)}
                      />
                    </HStack>
                    <Text type="supporting" color="secondary">
                      {tr(
                        'Eigene Termine starten automatisch; Gast-Termine per Schalter',
                        'Self-organized auto-join; attendee invites via toggle'
                      )}
                    </Text>
                  </HStack>

                  {pendingSeriesToggle && (
                    <SeriesToggleScopePrompt
                      sectionRef={seriesPromptRef}
                      testId="series-toggle-prompt"
                      event={pendingSeriesToggle.ev}
                      enabled={pendingSeriesToggle.enabled}
                      isBusy={oauthBusy !== null}
                      onChooseScope={(scope) =>
                        handleToggleSyncedEvent(
                          pendingSeriesToggle.ev,
                          pendingSeriesToggle.enabled,
                          scope
                        )
                      }
                      onCancel={() => setPendingSeriesToggle(null)}
                    />
                  )}

                  {prevSeries.openEvent && (
                    <PreviousSeriesContextCard
                      event={prevSeries.openEvent}
                      loading={prevSeries.loading}
                      error={prevSeries.error}
                      context={prevSeries.context}
                      onClose={prevSeries.close}
                      onSelectRecording={onSelectRecording}
                    />
                  )}

                  {upcomingSyncedEvents.length > 0 ? (
                    <>
                      <div className="md:hidden divide-y divide-[var(--color-border)] rounded-lg border border-[var(--color-border)] bg-[var(--color-background-surface)]">
                        {upcomingSyncedEvents.map((ev) => {
                          const toggleBusy = oauthBusy === `toggle-${ev.id}`;
                          const skipLabel = formatSkipReasonLabel(ev);
                          const effectiveValue =
                            pendingSeriesToggle?.ev.id === ev.id
                              ? pendingSeriesToggle.enabled
                              : ev.auto_record;
                          return (
                            <div key={ev.id} className="p-3.5">
                              <HStack justify="between" vAlign="start" gap={3}>
                                <VStack gap={1} className="min-w-0 flex-1">
                                  <HStack gap={1.5} vAlign="center" wrap="wrap">
                                    <Text
                                      type="body"
                                      weight="semibold"
                                      color="primary"
                                    >
                                      {ev.title ||
                                        tr('Kalendertermin', 'Calendar event')}
                                    </Text>
                                    {ev.series_id && (
                                      <Repeat className="h-3.5 w-3.5 shrink-0 text-[var(--color-text-secondary)]" />
                                    )}
                                    {skipLabel && (
                                      <Token
                                        size="sm"
                                        color="gray"
                                        label={skipLabel}
                                      />
                                    )}
                                  </HStack>
                                  <HStack gap={2} vAlign="center" wrap="wrap">
                                    <ProviderBadge
                                      provider={ev.meeting_provider}
                                      size="sm"
                                    />
                                    <Text
                                      type="supporting"
                                      color="secondary"
                                      hasTabularNumbers
                                    >
                                      {formatMeetingSlot(
                                        ev.starts_at,
                                        ev.ends_at,
                                        lang,
                                        CALENDAR_SLOT_OPTIONS
                                      )}
                                    </Text>
                                    {ev.series_id &&
                                      ev.status !== 'cancelled' && (
                                        <Button
                                          variant={
                                            prevSeries.openEvent?.id === ev.id
                                              ? 'secondary'
                                              : 'ghost'
                                          }
                                          size="sm"
                                          icon={
                                            <History className="h-3.5 w-3.5" />
                                          }
                                          label={tr(
                                            'Letzte Sitzung',
                                            'Last session'
                                          )}
                                          onClick={() => {
                                            setPendingSeriesToggle(null);
                                            prevSeries.toggleEvent(ev);
                                          }}
                                        />
                                      )}
                                    {ev.series_id &&
                                      ev.status !== 'cancelled' &&
                                      summaryTemplates.length > 0 && (
                                        <div
                                          className="w-44 max-w-full"
                                          data-testid={`calendar-series-template-mobile-${ev.id}`}
                                        >
                                          <Selector
                                            size="sm"
                                            label={tr(
                                              'Serien-Vorlage',
                                              'Series template'
                                            )}
                                            isLabelHidden
                                            isDisabled={oauthBusy !== null}
                                            value={
                                              ev.template_id &&
                                              summaryTemplates.some(
                                                (tpl) =>
                                                  tpl.id === ev.template_id
                                              )
                                                ? ev.template_id
                                                : '__auto__'
                                            }
                                            onChange={(val) =>
                                              handleUpdateSeriesTemplate(
                                                ev,
                                                val
                                              )
                                            }
                                            options={[
                                              {
                                                value: '__auto__',
                                                label: tr(
                                                  'Auto / Standard',
                                                  'Auto / Default'
                                                ),
                                              },
                                              ...summaryTemplates.map(
                                                (tpl) => ({
                                                  value: tpl.id,
                                                  label: tpl.name,
                                                })
                                              ),
                                            ]}
                                          />
                                        </div>
                                      )}
                                  </HStack>
                                </VStack>
                                {ev.status !== 'cancelled' && (
                                  <Switch
                                    size="sm"
                                    value={effectiveValue}
                                    isLoading={toggleBusy}
                                    isDisabled={oauthBusy !== null}
                                    label={
                                      effectiveValue
                                        ? tr('An', 'On')
                                        : tr('Aus', 'Off')
                                    }
                                    onChange={(checked) =>
                                      handleToggleSyncedEvent(ev, checked)
                                    }
                                  />
                                )}
                              </HStack>
                            </div>
                          );
                        })}
                      </div>

                      <div className="hidden md:block">
                        <Table<SyncedEventRow>
                          idKey="id"
                          density="balanced"
                          dividers="rows"
                          hasHover
                          data={upcomingSyncedEvents as SyncedEventRow[]}
                          columns={syncedColumns}
                        />
                      </div>
                    </>
                  ) : (
                    <EmptyState
                      isCompact
                      icon={<Calendar className="h-6 w-6" />}
                      title={tr(
                        'Keine anstehenden Konferenz-Termine',
                        'No upcoming conference meetings'
                      )}
                      description={tr(
                        'Termine mit Meet-, Teams-, Webex- oder Zoom-Link erscheinen automatisch.',
                        'Events with Meet, Teams, Webex, or Zoom links appear automatically.'
                      )}
                    />
                  )}

                  {pastSyncedEvents.length > 0 && (
                    <VStack gap={2} hAlign="stretch">
                      <HStack justify="start">
                        <Button
                          variant="ghost"
                          size="sm"
                          icon={
                            showPastSynced ? (
                              <ChevronUp className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5" />
                            )
                          }
                          label={
                            showPastSynced
                              ? tr('Vergangene ausblenden ({count})', 'Hide past ({count})', {
                                  count: pastSyncedEvents.length,
                                })
                              : tr('Vergangene 7 Tage ({count})', 'Past 7 days ({count})', {
                                  count: pastSyncedEvents.length,
                                })
                          }
                          onClick={() => setShowPastSynced((prev) => !prev)}
                        />
                      </HStack>
                      {showPastSynced && (
                        <>
                          <div className="hidden md:block">
                            <Table<SyncedEventRow>
                              idKey="id"
                              density="compact"
                              dividers="rows"
                              hasHover
                              data={pastSyncedEvents as SyncedEventRow[]}
                              columns={syncedColumns}
                            />
                          </div>
                          <div className="md:hidden rounded-lg border border-[var(--color-border)] divide-y divide-[var(--color-border)]">
                            {pastSyncedEvents.map((ev) => (
                              <div key={ev.id} className="p-3.5">
                                <VStack gap={1.5}>
                                  <HStack justify="between" vAlign="start" gap={2}>
                                    <div
                                      dir="auto"
                                      className="min-w-0 flex-1 wl-break-anywhere"
                                    >
                                      <Text
                                        type="body"
                                        weight="semibold"
                                        color="primary"
                                      >
                                        {ev.title ||
                                          tr('Kalendertermin', 'Calendar event')}
                                      </Text>
                                    </div>
                                    <StatusIndicator
                                      variant={
                                        ev.status === 'cancelled'
                                          ? 'error'
                                          : ev.recording_id
                                            ? 'success'
                                            : 'neutral'
                                      }
                                      weight="medium"
                                      label={
                                        ev.status === 'cancelled'
                                          ? tr('Abgesagt', 'Cancelled')
                                          : ev.recording_id
                                            ? tr('Erfasst', 'Recorded')
                                            : tr('Beendet', 'Ended')
                                      }
                                    />
                                  </HStack>
                                  <HStack
                                    justify="between"
                                    vAlign="center"
                                    wrap="wrap"
                                    gap={2}
                                  >
                                    <HStack gap={2} vAlign="center" wrap="wrap">
                                      <ProviderBadge
                                        provider={ev.meeting_provider}
                                        size="sm"
                                      />
                                      <Text
                                        type="supporting"
                                        color="secondary"
                                        hasTabularNumbers
                                      >
                                        {formatMeetingSlot(
                                          ev.starts_at,
                                          ev.ends_at,
                                          lang,
                                          CALENDAR_SLOT_OPTIONS
                                        )}
                                      </Text>
                                    </HStack>
                                    {ev.recording_id && (
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        label={tr('Öffnen', 'Open')}
                                        endContent={
                                          <ArrowRight className="h-3.5 w-3.5" />
                                        }
                                        onClick={() =>
                                          onSelectRecording(ev.recording_id!)
                                        }
                                      />
                                    )}
                                  </HStack>
                                </VStack>
                              </div>
                            ))}
                          </div>
                        </>
                      )}
                    </VStack>
                  )}
                </VStack>
              )}

              {(events.length > 0 || (!googleConn && !microsoftConn)) && (
                <VStack gap={3} id="calendar-list">
                  <HStack gap={2} vAlign="center">
                    <Heading level={2}>
                      {tr('E-Mail- & .ics-Einladungen', 'Email & .ics Invites')}
                    </Heading>
                    <Token
                      size="sm"
                      color="gray"
                      label={String(activeUpcomingIcsCount)}
                    />
                  </HStack>

                  {events.length === 0 ? (
                    <EmptyState
                      isCompact
                      icon={<Mail className="h-6 w-6" />}
                      title={tr(
                        'Noch keine Kalendereinladungen',
                        'No calendar invites yet'
                      )}
                      description={tr(
                        'Verbinden Sie oben Ihren Kalender oder laden Sie eine .ics-Datei hoch.',
                        'Connect your calendar above or upload an .ics invitation.'
                      )}
                    />
                  ) : (
                    <>
                      {upcomingIcsRows.length > 0 && (
                        <>
                          <div className="hidden md:block">
                            <Table<IcsEventRow>
                              idKey="_rowKey"
                              density="balanced"
                              dividers="rows"
                              hasHover
                              data={upcomingIcsRows}
                              columns={icsColumns}
                            />
                          </div>
                          <div className="md:hidden rounded-lg border border-[var(--color-border)] divide-y divide-[var(--color-border)]">
                            {upcomingIcsRows.map((ev) => {
                              const isAccepted =
                                ev.status === 'accepted' ||
                                ev.status === 'CONFIRMED' ||
                                ev.status === 'confirmed';
                              const statusLabel =
                                statusMap[ev.status] || ev.status;
                              const recId =
                                ev.recording_id ||
                                (ev.recording_ids && ev.recording_ids[0]) ||
                                null;
                              return (
                                <div key={ev._rowKey} className="p-3.5">
                                  <VStack gap={1.5}>
                                    <Text
                                      type="body"
                                      weight="semibold"
                                      color="primary"
                                    >
                                      {ev.title ||
                                        tr('Kalendertermin', 'Calendar event')}
                                    </Text>
                                    <HStack
                                      gap={2}
                                      vAlign="center"
                                      justify="between"
                                      wrap="wrap"
                                    >
                                      <HStack gap={2} vAlign="center" wrap="wrap">
                                        <StatusIndicator
                                          variant={
                                            isAccepted ? 'success' : 'error'
                                          }
                                          weight="medium"
                                          label={statusLabel}
                                        />
                                        {ev.provider && (
                                          <ProviderBadge provider={ev.provider} />
                                        )}
                                        <Text
                                          type="supporting"
                                          color="secondary"
                                          hasTabularNumbers
                                        >
                                          {formatMeetingSlot(
                                            ev.starts_at,
                                            ev.ends_at,
                                            lang,
                                            CALENDAR_SLOT_OPTIONS
                                          )}
                                        </Text>
                                      </HStack>
                                      {recId && (
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          label={tr('Öffnen', 'Open')}
                                          endContent={
                                            <ArrowRight className="h-3.5 w-3.5" />
                                          }
                                          onClick={() =>
                                            onSelectRecording(recId)
                                          }
                                        />
                                      )}
                                    </HStack>
                                  </VStack>
                                </div>
                              );
                            })}
                          </div>
                        </>
                      )}
                      {pastIcsRows.length > 0 && (
                        <VStack gap={2} hAlign="stretch">
                          <HStack justify="start">
                            <Button
                              variant="ghost"
                              size="sm"
                              icon={
                                showPastIcs ? (
                                  <ChevronUp className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                )
                              }
                              label={
                                showPastIcs
                                  ? tr('Vergangene ausblenden ({count})', 'Hide past ({count})', {
                                      count: pastIcsRows.length,
                                    })
                                  : tr('Vergangene anzeigen ({count})', 'Show past ({count})', {
                                      count: pastIcsRows.length,
                                    })
                              }
                              onClick={() => setShowPastIcs((prev) => !prev)}
                            />
                          </HStack>
                          {showPastIcs && (
                            <>
                              <div className="hidden md:block">
                                <Table<IcsEventRow>
                                  idKey="_rowKey"
                                  density="compact"
                                  dividers="rows"
                                  hasHover
                                  data={pastIcsRows}
                                  columns={icsColumns}
                                />
                              </div>
                              <div className="md:hidden rounded-lg border border-[var(--color-border)] divide-y divide-[var(--color-border)]">
                                {pastIcsRows.map((ev) => {
                                  const recId =
                                    ev.recording_id ||
                                    (ev.recording_ids && ev.recording_ids[0]) ||
                                    null;
                                  return (
                                    <div key={ev._rowKey} className="p-3.5">
                                      <VStack gap={1.5}>
                                        <div
                                          dir="auto"
                                          className="min-w-0 wl-break-anywhere"
                                        >
                                          <Text
                                            type="body"
                                            weight="semibold"
                                            color="primary"
                                          >
                                            {ev.title ||
                                              tr(
                                                'Kalendertermin',
                                                'Calendar event'
                                              )}
                                          </Text>
                                        </div>
                                        <HStack
                                          justify="between"
                                          vAlign="center"
                                          wrap="wrap"
                                          gap={2}
                                        >
                                          <Text
                                            type="supporting"
                                            color="secondary"
                                            hasTabularNumbers
                                          >
                                            {formatMeetingSlot(
                                              ev.starts_at,
                                              ev.ends_at,
                                              lang,
                                              CALENDAR_SLOT_OPTIONS
                                            )}
                                          </Text>
                                          {recId && (
                                            <Button
                                              variant="ghost"
                                              size="sm"
                                              label={tr('Öffnen', 'Open')}
                                              endContent={
                                                <ArrowRight className="h-3.5 w-3.5" />
                                              }
                                              onClick={() =>
                                                onSelectRecording(recId)
                                              }
                                            />
                                          )}
                                        </HStack>
                                      </VStack>
                                    </div>
                                  );
                                })}
                              </div>
                            </>
                          )}
                        </VStack>
                      )}
                    </>
                  )}
                </VStack>
              )}
            </VStack>
          </div>
        </LayoutContent>
      }
    />
  );
}
