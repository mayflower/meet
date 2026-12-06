import { useRef, useState } from 'react';
import {
  Calendar,
  Check,
  ShieldCheck,
  Upload,
  Video,
  X,
} from 'lucide-react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { getInstanceInfo, startCalendarOAuthConnect } from '../api';
import { formatMeetingSlot, useI18n } from '../i18n';
import type {
  CalendarConnectionInfo,
  CalendarSyncedEventInfo,
} from '../types';
import { ProviderBadge } from './ui/primitives';

const DISMISS_STORAGE_KEY = 'meet_onboarding_dismissed';

export function isOnboardingDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function persistOnboardingDismissed(): void {
  try {
    window.localStorage.setItem(DISMISS_STORAGE_KEY, '1');
  } catch {
    // ignore private-mode storage errors
  }
}

export interface FirstRunOnboardingProps {
  mode: 'full' | 'compact';
  calendarConnections: CalendarConnectionInfo[];
  upcomingSyncedEvents: CalendarSyncedEventInfo[];
  onToggleUpcomingEvent: (ev: CalendarSyncedEventInfo, enabled: boolean) => void;
  toggleBusyId: string | null;
  onFocusQuickJoin: () => void;
  onOpenIcsImport?: () => void;
  onNavigateCalendar?: () => void;
  onDismiss: () => void;
}

export function FirstRunOnboarding({
  mode,
  calendarConnections,
  upcomingSyncedEvents,
  onToggleUpcomingEvent,
  toggleBusyId,
  onFocusQuickJoin,
  onOpenIcsImport,
  onNavigateCalendar,
  onDismiss,
}: FirstRunOnboardingProps) {
  const { lang, tr } = useI18n();
  const instance = getInstanceInfo();
  const googleEnabled = Boolean(instance.calendarOAuth?.googleEnabled);
  const microsoftEnabled = Boolean(instance.calendarOAuth?.microsoftEnabled);
  const hasAnyOAuth = googleEnabled || microsoftEnabled;

  const [connecting, setConnecting] = useState<'google' | 'microsoft' | null>(
    null
  );
  const [connectError, setConnectError] = useState<string | null>(null);
  const connectLockRef = useRef(false);

  const hasConnectedCalendar = calendarConnections.length > 0;
  const hasAutoRecordedEvent = upcomingSyncedEvents.some((ev) => ev.auto_record);
  const nextUpcomingEvent = upcomingSyncedEvents[0] || null;
  const completedSteps =
    (hasConnectedCalendar ? 1 : 0) + (hasAutoRecordedEvent ? 1 : 0);

  const handleConnect = async (provider: 'google' | 'microsoft') => {
    if (connectLockRef.current) return;
    connectLockRef.current = true;
    setConnecting(provider);
    setConnectError(null);
    try {
      await startCalendarOAuthConnect(provider);
    } catch (err) {
      setConnectError(
        err instanceof Error
          ? err.message
          : tr(
              'Kalender-Verbindung konnte nicht gestartet werden.',
              'Could not start calendar connection.'
            )
      );
      setConnecting(null);
      connectLockRef.current = false;
    }
  };

  const handleDismiss = () => {
    persistOnboardingDismissed();
    onDismiss();
  };

  if (mode === 'compact') {
    if (!hasAnyOAuth || hasConnectedCalendar) return null;
    return (
      <section
        aria-label={tr('Kalender verbinden', 'Connect calendar')}
        data-testid="onboarding-compact-strip"
        className="rounded-xl border border-[var(--color-border)] bg-[var(--color-background-surface)] px-4 py-3"
      >
        <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
          <HStack gap={2} vAlign="center" className="min-w-0 flex-1">
            <Calendar className="h-4 w-4 shrink-0 wl-text-accent" />
            <VStack gap={0.5} className="min-w-0">
              <Text type="supporting" weight="semibold" color="primary">
                {tr(
                  'Automatische Protokolle direkt aus Ihrem Kalender',
                  'Automatic protocols straight from your calendar'
                )}
              </Text>
              <Text type="supporting" color="secondary">
                {tr(
                  'Einmalig verbinden — anstehende Meetings per Schalter aktivieren.',
                  'Connect once — toggle upcoming meetings with a single switch.'
                )}
              </Text>
            </VStack>
          </HStack>

          <HStack gap={2} vAlign="center" wrap="wrap">
            {googleEnabled && (
              <Button
                variant="primary"
                size="sm"
                icon={<Calendar className="h-3.5 w-3.5" />}
                isLoading={connecting === 'google'}
                isDisabled={connecting !== null}
                label={tr('Google Calendar', 'Google Calendar')}
                onClick={() => handleConnect('google')}
              />
            )}
            {microsoftEnabled && (
              <Button
                variant={googleEnabled ? 'secondary' : 'primary'}
                size="sm"
                icon={<Calendar className="h-3.5 w-3.5" />}
                isLoading={connecting === 'microsoft'}
                isDisabled={connecting !== null}
                label={tr('Microsoft 365', 'Microsoft 365')}
                onClick={() => handleConnect('microsoft')}
              />
            )}
            <Button
              variant="ghost"
              size="sm"
              label={tr('Später', 'Later')}
              onClick={handleDismiss}
            />
          </HStack>
        </HStack>

        {connectError && (
          <div className="pt-2">
            <Banner status="error" container="card" title={connectError} />
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label={tr('Erste Schritte', 'Getting started')}
      data-testid="onboarding-first-run"
      className="rounded-xl border border-[var(--color-border)] bg-[var(--color-background-surface)] overflow-hidden"
    >
      {/* Header */}
      <div className="px-4 py-4 sm:px-5 border-b border-[var(--color-border)]">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
          <VStack gap={1} className="min-w-0 flex-1">
            <HStack gap={2} vAlign="center" wrap="wrap">
              <Heading level={2}>
                {tr(
                  'In 2 Schritten zum ersten automatischen Protokoll',
                  'Two steps to your first automatic protocol'
                )}
              </Heading>
              <Token
                size="sm"
                color="gray"
                label={`${completedSteps}/2`}
              />
            </HStack>
            <Text type="supporting" color="secondary" className="max-w-[64ch]">
              {tr(
                'Verbinden Sie Ihren Kalender einmalig für automatische Teilnahme oder testen Sie sofort mit einem Meeting-Link.',
                'Connect your calendar once for automatic attendance or test immediately with a meeting link.'
              )}
            </Text>
          </VStack>

          <div className="self-start shrink-0">
            <Button
              variant="ghost"
              size="sm"
              icon={<X className="h-3.5 w-3.5" />}
              label={tr('Ausblenden', 'Dismiss')}
              onClick={handleDismiss}
            />
          </div>
        </div>
      </div>

      {/* Step list separated strictly by 1px hairlines (no nested cards) */}
      <div className="divide-y divide-[var(--color-border)]">
        {/* Step 1: Connect calendar */}
        <div className="px-4 py-4 sm:px-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <HStack gap={3} vAlign="start" className="min-w-0 flex-1">
              <span
                aria-hidden="true"
                className={
                  hasConnectedCalendar
                    ? 'mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full wl-brand-badge wl-text-accent border border-[var(--wl-accent-border)] bg-[var(--wl-accent-bg)]'
                    : 'mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--color-border)] text-[12px] font-semibold text-[var(--color-text-secondary)] tabular-nums'
                }
              >
                {hasConnectedCalendar ? <Check className="h-3.5 w-3.5" /> : '1'}
              </span>
              <VStack gap={0.5} className="min-w-0">
                <HStack gap={2} vAlign="center" wrap="wrap">
                  <Text type="body" weight="semibold" color="primary">
                    {tr('Kalender verbinden', 'Connect your calendar')}
                  </Text>
                  {hasConnectedCalendar && (
                    <Token
                      size="sm"
                      color="green"
                      label={tr('Verbunden', 'Connected')}
                    />
                  )}
                </HStack>
                <Text type="supporting" color="secondary" className="max-w-[58ch]">
                  {hasConnectedCalendar
                    ? calendarConnections
                        .map((c) => c.account_email)
                        .filter(Boolean)
                        .join(' · ')
                    : tr(
                        'Anstehende Meet-, Teams-, Webex- und Zoom-Termine erscheinen automatisch — fertige Protokoll-Links landen direkt im Termin.',
                        'Upcoming Meet, Teams, Webex, and Zoom meetings appear automatically — finished protocol links are written back into the invite.'
                      )}
                </Text>
              </VStack>
            </HStack>

            <HStack gap={2} vAlign="center" wrap="wrap">
              {!hasConnectedCalendar && googleEnabled && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Calendar className="h-3.5 w-3.5" />}
                  isLoading={connecting === 'google'}
                  isDisabled={connecting !== null}
                  label={tr(
                    'Google Calendar verbinden',
                    'Connect Google Calendar'
                  )}
                  onClick={() => handleConnect('google')}
                />
              )}
              {!hasConnectedCalendar && microsoftEnabled && (
                <Button
                  variant={googleEnabled ? 'secondary' : 'primary'}
                  size="sm"
                  icon={<Calendar className="h-3.5 w-3.5" />}
                  isLoading={connecting === 'microsoft'}
                  isDisabled={connecting !== null}
                  label={tr(
                    'Microsoft 365 verbinden',
                    'Connect Microsoft 365'
                  )}
                  onClick={() => handleConnect('microsoft')}
                />
              )}
              {!hasConnectedCalendar && !hasAnyOAuth && onOpenIcsImport && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Upload className="h-3.5 w-3.5" />}
                  label={tr('.ics importieren', 'Import .ics')}
                  onClick={onOpenIcsImport}
                />
              )}
              {hasConnectedCalendar && onNavigateCalendar && (
                <Button
                  variant="ghost"
                  size="sm"
                  label={tr('Kalender öffnen', 'Open calendar')}
                  onClick={onNavigateCalendar}
                />
              )}
            </HStack>
          </div>

          {connectError && (
            <div className="pt-2 ps-9">
              <Banner status="error" container="card" title={connectError} />
            </div>
          )}
        </div>

        {/* Step 2: Activate first meeting or test ad-hoc link */}
        <div className="px-4 py-4 sm:px-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <HStack gap={3} vAlign="start" className="min-w-0 flex-1">
              <span
                aria-hidden="true"
                className={
                  hasAutoRecordedEvent
                    ? 'mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full wl-text-accent border border-[var(--wl-accent-border)] bg-[var(--wl-accent-bg)]'
                    : 'mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--color-border)] text-[12px] font-semibold text-[var(--color-text-secondary)] tabular-nums'
                }
              >
                {hasAutoRecordedEvent ? <Check className="h-3.5 w-3.5" /> : '2'}
              </span>
              <VStack gap={1} className="min-w-0 flex-1">
                <Text type="body" weight="semibold" color="primary">
                  {nextUpcomingEvent
                    ? tr(
                        'Ersten Termin für die Aufnahme aktivieren',
                        'Enable recording on your first meeting'
                      )
                    : tr(
                        'Erstes Meeting aufzeichnen',
                        'Record your first meeting'
                      )}
                </Text>

                {nextUpcomingEvent ? (
                  <HStack gap={2} vAlign="center" wrap="wrap">
                    <Text type="supporting" weight="medium" color="primary">
                      {nextUpcomingEvent.title ||
                        tr('Kalendertermin', 'Calendar event')}
                    </Text>
                    <ProviderBadge
                      provider={nextUpcomingEvent.meeting_provider}
                      size="sm"
                    />
                    <Text
                      type="supporting"
                      color="secondary"
                      hasTabularNumbers
                    >
                      {formatMeetingSlot(
                        nextUpcomingEvent.starts_at,
                        nextUpcomingEvent.ends_at,
                        lang
                      )}
                    </Text>
                  </HStack>
                ) : (
                  <Text
                    type="supporting"
                    color="secondary"
                    className="max-w-[58ch]"
                  >
                    {tr(
                      'Fügen Sie oben einen Konferenz-Link ein, um den Bot sofort in ein laufendes Gespräch zu schicken — oder wählen Sie nach dem Sync einen Termin.',
                      'Paste any conference link above to dispatch the bot into a live call right away — or toggle an upcoming event after syncing.'
                    )}
                  </Text>
                )}
              </VStack>
            </HStack>

            <HStack gap={2} vAlign="center" wrap="wrap">
              {nextUpcomingEvent ? (
                <Switch
                  size="sm"
                  label={tr('Aufnehmen', 'Record')}
                  value={nextUpcomingEvent.auto_record}
                  isLoading={toggleBusyId === `toggle-${nextUpcomingEvent.id}`}
                  isDisabled={toggleBusyId !== null}
                  onChange={(nextVal) =>
                    onToggleUpcomingEvent(nextUpcomingEvent, nextVal)
                  }
                />
              ) : null}
              <Button
                variant={
                  hasConnectedCalendar && !nextUpcomingEvent
                    ? 'primary'
                    : 'secondary'
                }
                size="sm"
                icon={<Video className="h-3.5 w-3.5" />}
                label={tr('Link einfügen', 'Paste link')}
                onClick={onFocusQuickJoin}
              />
            </HStack>
          </div>
        </div>
      </div>

      {/* Quiet participant trust footer */}
      <div className="px-4 py-3 sm:px-5 border-t border-[var(--color-border)] bg-[var(--color-background-muted)]/40">
        <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
          <HStack gap={2} vAlign="center" className="min-w-0 flex-1">
            <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--color-text-secondary)]" />
            <Text type="supporting" color="secondary">
              {tr(
                'Isolierte Sprecherspuren ohne Stimmprofile — Teilnehmende steuern jederzeit per „no“ oder „#pause“ im Meeting-Chat.',
                'Isolated speaker tracks with zero voiceprints — participants control capture anytime via “no” or “#pause” in chat.'
              )}
            </Text>
          </HStack>
          <a
            href={`/privacy?lang=${lang}`}
            className="inline-flex min-h-[28px] items-center text-[13px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] underline shrink-0"
          >
            {tr('Datenschutz', 'Privacy')}
          </a>
        </HStack>
      </div>
    </section>
  );
}
