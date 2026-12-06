import { Link2, Pause, RotateCcw } from 'lucide-react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { formatDurationHuman } from '../api';
import { useI18n } from '../i18n';
import type {
  CalendarConnectionInfo,
  RecordingDetail,
  TranscriptExport,
} from '../types';
import { LiveWaveform } from './ui/primitives';

export interface MeetingStatusBannersProps {
  recording: RecordingDetail;
  transcript: TranscriptExport;
  botName: string;
  lobbyTimeoutSeconds: number;
  isOperator: boolean;
  isNormalEnd: boolean;
  canRejoin: boolean;
  reason: string | null | undefined;
  explanation: string | null | undefined;
  actionError: string | null;
  busyAction: string | null;
  dismissedCalendarScopeNotice: boolean;
  calendarConnections: CalendarConnectionInfo[];
  onDismissActionError: () => void;
  onDismissCalendarScopeNotice: () => void;
  onRejoin: () => void;
  onReconnectCalendar: (provider: 'google' | 'microsoft') => void;
  onOpenCalendar?: () => void;
}

const REASON_TITLES_DE: Record<string, string> = {
  lobby_timeout: 'Zeitüberschreitung im Warteraum',
  empty_room_timeout: 'Meeting ohne aktive Teilnehmende beendet',
  removed: 'Aus dem Meeting entfernt',
  join_button_missing: 'Beitritt im Konferenz-Client nicht möglich',
  join_click_failed: 'Beitritt im Konferenz-Client fehlgeschlagen',
  guest_name_missing: 'Gast-Beitritt nicht freigegeben',
  guest_name_input_failed: 'Gastname konnte nicht eingetragen werden',
  auth_session_missing: 'Anmeldung für diesen Anbieter erforderlich',
  human_verification_required: 'Manuelle Sicherheitsprüfung erforderlich',
  microphone_state_unconfirmed: 'Mikrofonstatus konnte nicht gesichert werden',
  browser_bridge_rejected: 'Browser-Sitzung abgebrochen',
  worker_failed: 'Aufnahme-Assistent unerwartet beendet',
  cancelled: 'Aufnahme gestoppt',
  max_duration_reached: 'Maximale Aufnahmedauer erreicht',
};

const REASON_TITLES_EN: Record<string, string> = {
  lobby_timeout: 'Waiting room timed out',
  empty_room_timeout: 'Meeting ended with no active participants',
  removed: 'Removed from meeting',
  join_button_missing: 'Could not join conference room',
  join_click_failed: 'Conference join failed',
  guest_name_missing: 'Guest join is not enabled',
  guest_name_input_failed: 'Could not enter guest name',
  auth_session_missing: 'Provider sign-in required',
  human_verification_required: 'Manual security verification required',
  microphone_state_unconfirmed: 'Could not verify muted microphone state',
  browser_bridge_rejected: 'Browser capture session rejected',
  worker_failed: 'Recording assistant stopped unexpectedly',
  cancelled: 'Recording stopped',
  max_duration_reached: 'Maximum recording duration reached',
};

export function MeetingStatusBanners({
  recording,
  transcript,
  botName,
  lobbyTimeoutSeconds,
  isOperator,
  isNormalEnd,
  canRejoin,
  reason,
  explanation,
  actionError,
  busyAction,
  dismissedCalendarScopeNotice,
  calendarConnections,
  onDismissActionError,
  onDismissCalendarScopeNotice,
  onRejoin,
  onReconnectCalendar,
  onOpenCalendar,
}: MeetingStatusBannersProps) {
  const { tr } = useI18n();
  const live = recording.live_status;
  const localizedReasonTitle =
    reason && REASON_TITLES_EN[reason]
      ? tr(REASON_TITLES_DE[reason] || REASON_TITLES_EN[reason], REASON_TITLES_EN[reason])
      : tr('Sitzungshinweis', 'Session notice');

  const reconnectProvider: 'google' | 'microsoft' | null =
    transcript.calendar_link_provider === 'google' ||
    transcript.calendar_link_provider === 'microsoft'
      ? transcript.calendar_link_provider
      : calendarConnections.length === 1
        ? calendarConnections[0].provider
        : recording.provider === 'google_meet' &&
            calendarConnections.some((c) => c.provider === 'google')
          ? 'google'
          : recording.provider === 'teams' &&
              calendarConnections.some((c) => c.provider === 'microsoft')
            ? 'microsoft'
            : null;
  const reconnectLabel =
    reconnectProvider === 'google'
      ? tr('Google Kalender neu verbinden', 'Reconnect Google Calendar')
      : reconnectProvider === 'microsoft'
        ? tr('Microsoft 365 neu verbinden', 'Reconnect Microsoft 365')
        : null;

  return (
    <>
      {actionError && (
        <Banner
          status="error"
          container="card"
          title={actionError}
          isDismissable
          onDismiss={onDismissActionError}
        />
      )}

      {(recording.participation === 'starting' ||
        recording.participation === 'preparing' ||
        recording.participation === 'joining') && (
        <Banner
          status="info"
          container="card"
          title={tr(
            '„{botName}“ tritt dem Meeting bei…',
            '“{botName}” is joining the meeting…',
            { botName }
          )}
          description={tr(
            'Falls ein Warteraum aktiv ist, lassen Sie den Zuhörer bitte im Meeting-Fenster zu.',
            'If a waiting room is active, please admit the assistant in the meeting window.'
          )}
        />
      )}

      {recording.participation === 'waiting_admission' && (
        <Banner
          status="warning"
          container="card"
          title={tr(
            'Warteraum aktiv: Bitte „{botName}“ jetzt im Meeting zulassen',
            'Waiting room active: Please admit “{botName}” in the meeting',
            { botName }
          )}
          description={tr('Timeout nach {minutes} Min.', 'Timeout after {minutes} min.', {
            minutes: Math.round(lobbyTimeoutSeconds / 60),
          })}
        />
      )}

      {live?.is_active && recording.participation === 'capturing' && (
        <div
          id="live-status-banner"
          role="status"
          aria-live="polite"
          className={`${live.paused ? 'wl-lobby-card' : 'wl-live-card'} p-3.5`}
        >
          <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
            <HStack gap={3} vAlign="start" wrap="nowrap">
              {live.paused ? (
                <span className="mt-0.5 shrink-0 inline-flex h-7 w-7 items-center justify-center rounded-full wl-warn-badge">
                  <Pause className="h-3.5 w-3.5" />
                </span>
              ) : (
                <span className="mt-1 shrink-0 inline-flex">
                  <LiveWaveform active={Boolean(live.speech_active)} />
                </span>
              )}
              <VStack gap={0.5} className="min-w-0 flex-1">
                <HStack gap={2} vAlign="center" wrap="wrap">
                  <Text type="body" weight="bold">
                    {live.paused
                      ? tr(
                          'Off the Record — Aufnahme im Konferenz-Chat pausiert',
                          'Off the Record — Recording paused via meeting chat'
                        )
                      : live.speech_active
                        ? tr(
                            'Ton wird aufgezeichnet — Sprachaktivität erkannt',
                            'Recording audio — voice activity detected'
                          )
                        : tr(
                            'Live-Aufnahme bereit — warte auf Sprache',
                            'Live capture ready — waiting for speech'
                          )}
                  </Text>
                  {!live.paused &&
                    live.speech_active &&
                    (live.active_speakers?.length ?? 0) > 0 && (
                      <Token
                        size="sm"
                        color="green"
                        label={live.active_speakers!.join(', ')}
                      />
                    )}
                </HStack>
                <Text type="supporting" color="secondary">
                  {live.paused
                    ? tr(
                        'Im Konferenz-Chat „#resume“ oder „#weiter“ senden, um fortzufahren.',
                        'Type "#resume" in the meeting chat to continue recording.'
                      )
                    : tr(
                        'Audiospuren zugeordnet: {bound}/{total} · Sprache: {speech} · Chat: „no“ (Opt-out), „#pause“ (Pause)',
                        'Bound audio tracks: {bound}/{total} · Speech: {speech} · Chat: “no” (opt-out), “#pause” (pause)',
                        {
                          bound: live.bound_named_receivers ?? 0,
                          total: live.total_receivers ?? 0,
                          speech: formatDurationHuman(live.active_audio_seconds || 0),
                        }
                      )}
                </Text>
              </VStack>
            </HStack>
          </HStack>
        </div>
      )}

      {(recording.participation === 'ended' ||
        recording.participation === 'unknown') &&
        !isNormalEnd &&
        (explanation || reason) && (
          <Banner
            status="error"
            container="card"
            title={localizedReasonTitle}
            description={
              explanation ||
              tr(
                'Die Sitzung wurde vorzeitig beendet.',
                'The session ended early.'
              )
            }
            endContent={
              canRejoin ? (
                <span id="rejoin-rec-btn">
                  <Button
                    variant="primary"
                    size="sm"
                    isLoading={busyAction === 'rejoin'}
                    icon={<RotateCcw className="h-3.5 w-3.5" />}
                    label={tr('Erneut beitreten', 'Rejoin meeting')}
                    onClick={onRejoin}
                  />
                </span>
              ) : undefined
            }
          />
        )}

      {isOperator &&
        !dismissedCalendarScopeNotice &&
        !transcript.calendar_link_synced_at &&
        transcript.calendar_link_error ===
          'insufficient_calendar_write_scope' && (
          <Banner
            status="warning"
            container="card"
            isDismissable
            onDismiss={onDismissCalendarScopeNotice}
            title={tr(
              'Protokoll-Link konnte nicht automatisch im Kalender eingetragen werden',
              'Protocol link could not be written back to your calendar automatically'
            )}
            description={tr(
              'Ihre Kalender-Verbindung nutzt noch eine ältere Nur-Lesen-Berechtigung. Nach einmaligem Neuverbinden trägt mAIstack meet den Protokoll-Link automatisch nach.',
              'Your calendar connection still uses read-only permissions. Reconnecting once automatically writes the protocol link back into the event.'
            )}
            endContent={
              reconnectProvider && reconnectLabel ? (
                <Button
                  variant="secondary"
                  size="sm"
                  isLoading={busyAction === 'reconnect-calendar'}
                  isDisabled={busyAction !== null}
                  icon={<Link2 className="h-3.5 w-3.5" />}
                  label={reconnectLabel}
                  onClick={() => onReconnectCalendar(reconnectProvider)}
                />
              ) : onOpenCalendar ? (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Link2 className="h-3.5 w-3.5" />}
                  label={tr('Zum Kalender', 'Open Calendar')}
                  onClick={onOpenCalendar}
                />
              ) : undefined
            }
          />
        )}
    </>
  );
}
