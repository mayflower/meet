import { Suspense, lazy, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Edit3,
  FolderOpen,
  Globe,
  Link2,
  RotateCcw,
  Share2,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import {
  Layout,
  LayoutContent,
  LayoutHeader,
} from '@astryxdesign/core/Layout';
import { Breadcrumbs, BreadcrumbItem } from '@astryxdesign/core/Breadcrumbs';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Button } from '@astryxdesign/core/Button';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Selector } from '@astryxdesign/core/Selector';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TabList, Tab } from '@astryxdesign/core/TabList';
import { Token } from '@astryxdesign/core/Token';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import {
  ApiError,
  cancelRecording,
  deleteRecording,
  downloadExportFile,
  fetchExportText,
  formatDurationHuman,
  formatRecordingTitle,
  formatWallClockTime,
  getFailureReasons,
  getInstanceInfo,
  issueReaderToken,
  linkRecordingInCalendar,
  rejoinRecording,
  retryMailDelivery,
  startCalendarOAuthConnect,
  updateRecordingProtocol,
} from '../api';
import {
  buildAsrLanguageOptions,
  formatAsrLanguageLabel,
  useI18n,
} from '../i18n';
import {
  formatBotDisplayName,
  type AuthMode,
  type CalendarConnectionInfo,
  type RecordingDetail,
  type SummaryTemplateItem,
  type TranscriptExport,
} from '../types';
import { MeetingStatusBanners } from './MeetingStatusBanners';
import { TranscriptTab } from './TranscriptTab';
import { LiveWaveform, ProviderBadge, StatusBadge } from './ui/primitives';

const DiagnosticsTab = lazy(() =>
  import('./DiagnosticsTab').then((m) => ({ default: m.DiagnosticsTab }))
);
const SourcesTab = lazy(() =>
  import('./SourcesTab').then((m) => ({ default: m.SourcesTab }))
);

export interface MeetingDetailViewProps {
  authMode: AuthMode;
  recording: RecordingDetail | null;
  transcript: TranscriptExport | null;
  calendarConnections?: CalendarConnectionInfo[];
  summaryTemplates?: SummaryTemplateItem[];
  focusKeyframeId?: string | null;
  focusTimestampSeconds?: number | null;
  focusSection?: 'summary' | 'notes' | null;
  isLoading: boolean;
  loadError?: unknown;
  onRefresh: () => void;
  onDeleted: () => void;
  onBackToOverview?: () => void;
  onOpenCalendar?: () => void;
  onOpenGlossary?: () => void;
  onGlossaryUpdated?: () => void;
}

export function MeetingDetailView({
  authMode,
  recording,
  transcript,
  calendarConnections = [],
  summaryTemplates = [],
  focusKeyframeId,
  focusTimestampSeconds,
  focusSection,
  isLoading,
  loadError,
  onRefresh,
  onDeleted,
  onBackToOverview,
  onOpenCalendar,
  onOpenGlossary,
  onGlossaryUpdated,
}: MeetingDetailViewProps) {
  const { lang, localeTag, tr } = useI18n();
  const [activeTab, setActiveTab] = useState<
    'transcript' | 'sources' | 'diagnostics'
  >('transcript');
  const [selectedSourceFilter, setSelectedSourceFilter] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busyActionRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dismissedCalendarScopeNotice, setDismissedCalendarScopeNotice] =
    useState(false);
  const [copiedTranscript, setCopiedTranscript] = useState(false);
  const [copiedShareLink, setCopiedShareLink] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [languageDialogOpen, setLanguageDialogOpen] = useState(false);
  const [manualCopyPayload, setManualCopyPayload] = useState<{
    title: string;
    value: string;
    multiline?: boolean;
  } | null>(null);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');

  const isOperator = authMode.kind === 'operator';
  const isAdmin =
    authMode.kind === 'operator' && (!authMode.user || authMode.user.isAdmin);
  const token = authMode.kind === 'unauthenticated' ? '' : authMode.token;
  const instance = getInstanceInfo();
  const failureReasons = getFailureReasons(lang);

  if (!recording || !transcript) {
    if (isLoading) {
      return (
        <Layout
          height="fill"
          header={
            <LayoutHeader hasDivider paddingBlockEnd={0}>
              <div className="wl-page-container">
                <VStack gap={2} paddingBlockEnd={3}>
                  <div className="h-4 w-36 rounded bg-[var(--color-background-muted)]" />
                  <div className="h-8 w-72 max-w-full rounded-md bg-[var(--color-background-muted)]" />
                  <HStack gap={2} vAlign="center">
                    <div className="h-6 w-24 rounded-full bg-[var(--color-background-muted)]" />
                    <div className="h-5 w-28 rounded-full bg-[var(--color-background-muted)]" />
                  </HStack>
                </VStack>
              </div>
            </LayoutHeader>
          }
          content={
            <LayoutContent>
              <div
                className="wl-page-container py-6"
                role="status"
                aria-live="polite"
              >
                <HStack gap={2} vAlign="center">
                  <LiveWaveform />
                  <Text type="supporting" color="secondary">
                    {tr('Lade Protokoll…', 'Loading protocol…')}
                  </Text>
                </HStack>
              </div>
            </LayoutContent>
          }
        />
      );
    }
    const isNotFound = loadError instanceof ApiError && loadError.status === 404;
    const errText =
      loadError instanceof Error
        ? loadError.message
        : loadError
          ? String(loadError)
          : null;
    return (
      <Layout
        height="fill"
        content={
          <LayoutContent>
            <EmptyState
              headingLevel={1}
              icon={<FolderOpen className="h-8 w-8" />}
              title={
                isNotFound || !loadError
                  ? tr('Besprechung nicht gefunden', 'Meeting not found')
                  : tr(
                      'Protokoll konnte nicht geladen werden',
                      'Failed to load protocol'
                    )
              }
              description={
                !isNotFound && errText
                  ? errText
                  : tr(
                      'Das Protokoll ist nicht verfügbar oder Ihre Berechtigung ist abgelaufen.',
                      'This protocol is unavailable or your access has expired.'
                    )
              }
              actions={
                <HStack gap={2} wrap="wrap" justify="center">
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<RotateCcw className="h-3.5 w-3.5" />}
                    label={tr('Erneut laden', 'Retry')}
                    onClick={onRefresh}
                  />
                  {isOperator && onBackToOverview && (
                    <Button
                      variant="ghost"
                      size="sm"
                      label={tr(
                        'Zurück zu den Aufnahmen',
                        'Back to recordings'
                      )}
                      onClick={onBackToOverview}
                    />
                  )}
                </HStack>
              }
            />
          </LayoutContent>
        }
      />
    );
  }

  const canCancel =
    isOperator &&
    recording.participation !== 'ended' &&
    !recording.cancelled_at;
  const canRejoin = isOperator && recording.participation === 'ended';

  const timeOriginUtc =
    transcript.time_origin_utc || transcript.scheduled_period?.start;

  const handleCopyTranscript = async () => {
    setActionError(null);
    const singleLine = (val?: string | null) =>
      (val || '').replace(/\s+/g, ' ').trim();
    let body: string;
    if (
      token &&
      (recording.processing === 'completed' ||
        recording.processing === 'failed')
    ) {
      try {
        body = await fetchExportText(token, recording.id, 'md');
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return;
      }
    } else {
      const mdLines: string[] = [
        `# ${singleLine(formatRecordingTitle(recording))}`,
        '',
      ];
      const protocolViewUrl = `${window.location.origin}/ui#view=meetings&id=${encodeURIComponent(recording.id)}`;
      const formatMdCitation = (item: {
        timestamp?: string;
        offset_seconds?: number;
      }): string => {
        const tsVal = singleLine(item.timestamp);
        if (!tsVal) return '';
        if (
          typeof item.offset_seconds === 'number' &&
          Number.isFinite(item.offset_seconds)
        ) {
          return ` · [\`${tsVal}\`](${protocolViewUrl}&t=${Math.max(0, Math.round(item.offset_seconds))})`;
        }
        return ` · \`${tsVal}\``;
      };
      const sum = transcript.summary;
      const sumText = sum?.summary?.trim() || '';
      const sumDecisions = (sum?.decisions || []).filter((d) =>
        singleLine(d.text)
      );
      const sumTopics = (sum?.topics || []).filter(
        (t) => singleLine(t.title) || singleLine(t.details)
      );
      const sumActions = (sum?.action_items || []).filter((a) =>
        singleLine(a.task)
      );
      if (sumText || sumDecisions.length > 0 || sumTopics.length > 0) {
        mdLines.push(`## ${tr('Zusammenfassung', 'Summary')}`, '');
        if (sumText) {
          mdLines.push(sumText, '');
        }
        if (sumDecisions.length > 0) {
          mdLines.push(`### ${tr('Entscheidungen', 'Decisions')}`, '');
          for (const d of sumDecisions) {
            mdLines.push(`- ${singleLine(d.text)}${formatMdCitation(d)}`);
          }
          mdLines.push('');
        }
        if (sumTopics.length > 0) {
          mdLines.push(
            `### ${tr('Besprochene Themen & Ergebnisse', 'Key Topics & Outcomes')}`,
            ''
          );
          for (const t of sumTopics) {
            const titlePart = singleLine(t.title) || tr('Thema', 'Topic');
            const detailPart = singleLine(t.details);
            const citeSuffix = formatMdCitation(t);
            mdLines.push(
              detailPart
                ? `- **${titlePart}:** ${detailPart}${citeSuffix}`
                : `- **${titlePart}**${citeSuffix}`
            );
          }
          mdLines.push('');
        }
      }
      if (sumActions.length > 0) {
        mdLines.push(`## ${tr('To-Do-Liste', 'To-Do List')}`, '');
        for (const item of sumActions) {
          const owner = singleLine(item.owner) || tr('Team', 'Team');
          const dueVal = singleLine(item.due);
          const dueSuffix = dueVal ? ` _(${tr('Fällig', 'Due')}: ${dueVal})_` : '';
          mdLines.push(
            `- [ ] **${owner}:** ${singleLine(item.task)}${dueSuffix}${formatMdCitation(item)}`
          );
        }
        mdLines.push('');
      }
      const notesVal = (transcript.notes || '').trim();
      if (notesVal) {
        mdLines.push(`## ${tr('Notizen', 'Notes')}`, '', notesVal, '');
      }
      mdLines.push(`## ${tr('Transkript', 'Transcript')}`, '');
      const segs = transcript.segments || [];
      const kfs = transcript.keyframes || [];
      const pauses = transcript.pause_windows || [];
      const optOuts = transcript.opted_out_windows || [];
      if (
        segs.length === 0 &&
        kfs.length === 0 &&
        pauses.length === 0 &&
        optOuts.length === 0
      ) {
        mdLines.push(
          tr(
            '_Noch keine transkribierten Segmente vorhanden._',
            '_No transcribed segments yet._'
          )
        );
      } else {
        const timeline = [
          ...pauses.map((pw) => {
            const startLbl = formatWallClockTime(
              pw.offset_seconds,
              timeOriginUtc
            );
            const endLbl =
              pw.end_offset_seconds != null
                ? formatWallClockTime(pw.end_offset_seconds, timeOriginUtc)
                : tr('laufend', 'ongoing');
            const bySuffix = singleLine(pw.by) ? ` (${singleLine(pw.by)})` : '';
            return {
              offset: pw.offset_seconds,
              rank: 0,
              line: `> **[${startLbl} – ${endLbl}] ${tr('Off-the-Record-Pause', 'Off-the-Record Pause')}${bySuffix}:** ${tr('Aufnahme im Chat pausiert.', 'Recording paused via chat.')}`,
            };
          }),
          ...optOuts.map((ow) => {
            const startLbl = formatWallClockTime(
              ow.offset_seconds,
              timeOriginUtc
            );
            const endLbl =
              ow.end_offset_seconds != null
                ? formatWallClockTime(ow.end_offset_seconds, timeOriginUtc)
                : tr('laufend', 'ongoing');
            return {
              offset: ow.offset_seconds,
              rank: 1,
              line: `> **[${startLbl} – ${endLbl}] (OPTED OUT COMMENT):** ${tr('Beitrag aufgrund von Opt-out nicht aufgezeichnet.', 'Contribution omitted due to opt-out.')}`,
            };
          }),
          ...kfs.map((kf, idx) => {
            const kfTarget = kf.id
              ? `${protocolViewUrl}&keyframe=${encodeURIComponent(kf.id)}`
              : protocolViewUrl;
            const slideSuffix =
              kfs.length > 1
                ? ` _(${tr('Folie', 'Slide')} ${idx + 1}/${kfs.length})_`
                : '';
            return {
              offset: kf.offset_seconds,
              rank: 1,
              line: `> **[${formatWallClockTime(kf.offset_seconds, timeOriginUtc)}] ${tr('Bildschirmfreigabe', 'Screen share')} (${singleLine(kf.presenter)}):** [${protocolViewUrl}](${kfTarget})${slideSuffix}`,
            };
          }),
          ...segs.map((s) => ({
            offset: s.start,
            rank: 2,
            line: `**${singleLine(s.speaker_label)}** (\`${formatWallClockTime(s.start, timeOriginUtc)} – ${formatWallClockTime(s.end, timeOriginUtc)}\`): ${singleLine(s.text)}`,
          })),
        ].sort((a, b) => a.offset - b.offset || a.rank - b.rank);
        for (const item of timeline) {
          mdLines.push(item.line, '');
        }
      }
      body = mdLines.join('\n').trimEnd() + '\n';
    }
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(body);
        setCopiedTranscript(true);
        setTimeout(() => setCopiedTranscript(false), 1800);
        return;
      } catch {
        // Fallback to manual selectable copy dialog below
      }
    }
    setManualCopyPayload({
      title: tr('Markdown manuell kopieren', 'Copy Markdown manually'),
      value: body,
      multiline: true,
    });
  };

  const runExclusiveAction = async (
    actionKey: string,
    fn: () => Promise<void>
  ) => {
    if (!token || busyActionRef.current) return;
    busyActionRef.current = true;
    setActionError(null);
    setBusyAction(actionKey);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      busyActionRef.current = false;
      setBusyAction(null);
    }
  };

  const handleSwitchAsrLanguage = async (nextLang: string) => {
    if (!nextLang) return;
    await runExclusiveAction('language', async () => {
      await updateRecordingProtocol(token, recording.id, {
        language: nextLang,
      });
      onRefresh();
    });
  };

  const handleSaveTitle = async () => {
    if (!titleDraft.trim()) return;
    await runExclusiveAction('title', async () => {
      await updateRecordingProtocol(token, recording.id, {
        title: titleDraft.trim().slice(0, 240),
      });
      setIsEditingTitle(false);
      onRefresh();
    });
  };

  const handleShareReaderLink = async () => {
    await runExclusiveAction('share', async () => {
      const res = await issueReaderToken(token, recording.id);
      const shareUrl = `${window.location.origin}/ui#token=${encodeURIComponent(res.ui_token)}`;
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(shareUrl);
          setCopiedShareLink(true);
          setTimeout(() => setCopiedShareLink(false), 2500);
          return;
        } catch {
          // Fallback to manual selectable copy dialog below
        }
      }
      setManualCopyPayload({
        title: tr('Leselink manuell kopieren', 'Copy read-only link manually'),
        value: shareUrl,
        multiline: false,
      });
    });
  };

  const handleRejoin = async () => {
    await runExclusiveAction('rejoin', async () => {
      await rejoinRecording(token, recording.id);
      onRefresh();
    });
  };

  const handleCancelConfirmed = async () => {
    await runExclusiveAction('cancel', async () => {
      await cancelRecording(token, recording.id);
      setConfirmCancelOpen(false);
      onRefresh();
    });
  };

  const handleDeleteConfirmed = async () => {
    await runExclusiveAction('delete', async () => {
      await deleteRecording(token, recording.id);
      setConfirmDeleteOpen(false);
      onDeleted();
    });
  };

  const handleRetryMail = async () => {
    await runExclusiveAction('retry-mail', async () => {
      await retryMailDelivery(token, recording.id);
      onRefresh();
    });
  };

  const handleDownload = async (format: 'txt' | 'vtt' | 'json' | 'md') => {
    if (!token) return;
    setActionError(null);
    try {
      await downloadExportFile(token, recording.id, format);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLinkInCalendar = async () => {
    await runExclusiveAction('calendar-link', async () => {
      await linkRecordingInCalendar(token, recording.id);
      onRefresh();
    });
  };

  const lastAttempt =
    recording.attempts && recording.attempts.length > 0
      ? recording.attempts[recording.attempts.length - 1]
      : null;
  const reason =
    recording.participation_reason || lastAttempt?.end_reason || '';
  const sampleSec = Math.round(
    (recording.ingest?.durable_sample_count || 0) / 16000
  );
  const timelineDurationSec = (() => {
    const ingestDur = recording.ingest?.duration_seconds;
    if (typeof ingestDur === 'number' && Number.isFinite(ingestDur) && ingestDur > 0) {
      return Math.round(ingestDur);
    }
    if (transcript.time_origin_utc && transcript.last_known_audio_utc) {
      const span = Math.round(
        (Date.parse(transcript.last_known_audio_utc) -
          Date.parse(transcript.time_origin_utc)) /
          1000
      );
      if (Number.isFinite(span) && span > 0) return span;
    }
    return sampleSec;
  })();
  const isNormalEnd =
    !reason ||
    reason === 'normal' ||
    reason === 'room_empty' ||
    reason === 'meeting_ended' ||
    reason === 'source_binding_unverified' ||
    ((reason === 'cancelled' || reason === 'deadline') &&
      (sampleSec > 0 || timelineDurationSec > 0));
  const hasError =
    recording.processing === 'failed' ||
    ((recording.participation === 'ended' ||
      recording.participation === 'unknown') &&
      !isNormalEnd);
  const explanation = reason ? failureReasons[reason] || '' : '';
  const botName = formatBotDisplayName(recording, instance.assistantName);

  const startFormatted = new Date(recording.starts_at).toLocaleString(
    localeTag,
    {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }
  );

  const operatorMenuItems = [
    ...(isOperator && recording.participation === 'ended'
      ? [
          {
            id: 'switch-language',
            label: tr(
              'Transkriptionssprache ändern…',
              'Change transcription language…'
            ),
            icon: <Globe className="h-3.5 w-3.5" />,
            onClick: () => setLanguageDialogOpen(true),
          },
        ]
      : []),
    ...(isOperator && recording.processing === 'completed'
      ? [
          {
            id: 'calendar-link',
            label: transcript.calendar_link_synced_at
              ? tr(
                  'Kalender-Link aktualisieren',
                  'Update calendar link'
                )
              : tr(
                  'Im Kalendertermin verlinken',
                  'Link in calendar event'
                ),
            icon: <Link2 className="h-3.5 w-3.5" />,
            onClick: handleLinkInCalendar,
          },
        ]
      : []),
    ...(canRejoin
      ? [
          {
            id: 'rejoin',
            label: tr(
              'Bot erneut ins Meeting schicken',
              'Send bot back into meeting'
            ),
            icon: <RotateCcw className="h-3.5 w-3.5" />,
            onClick: handleRejoin,
          },
        ]
      : []),
    {
      id: 'delete',
      label: tr('Aufnahme löschen…', 'Delete recording…'),
      variant: 'destructive' as const,
      icon: <Trash2 className="h-3.5 w-3.5" />,
      onClick: () => setConfirmDeleteOpen(true),
    },
  ];

  return (
    <>
      <Layout
        height="fill"
        content={
          <LayoutContent>
            <div className="wl-page-container--wide">
              <VStack gap={3}>
                <div className="pt-2">
                  <VStack gap={2}>
                    {isOperator && onBackToOverview && (
                      <Breadcrumbs
                        variant="supporting"
                        label={tr('Pfadnavigation', 'Breadcrumb')}
                      >
                        <BreadcrumbItem onClick={onBackToOverview}>
                          {tr('Aufnahmen', 'Recordings')}
                        </BreadcrumbItem>
                        <BreadcrumbItem isCurrent>
                          <span className="inline-block max-w-[210px] sm:max-w-none truncate align-bottom">
                            {formatRecordingTitle(recording)}
                          </span>
                        </BreadcrumbItem>
                      </Breadcrumbs>
                    )}

                    <div className="flex flex-wrap md:flex-nowrap items-start justify-between gap-3">
                      <VStack gap={1.5} className="min-w-0 flex-1">
                        {isEditingTitle ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              handleSaveTitle();
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                setIsEditingTitle(false);
                              }
                            }}
                          >
                            <HStack gap={1.5} vAlign="center" wrap="wrap">
                              <div className="w-64 max-w-full">
                                <TextInput
                                  label={tr('Sitzungstitel', 'Meeting title')}
                                  isLabelHidden
                                  size="sm"
                                  value={titleDraft}
                                  onChange={(val) => setTitleDraft(val)}
                                  placeholder={tr(
                                    'Sitzungstitel',
                                    'Meeting title'
                                  )}
                                />
                              </div>
                              <Button
                                type="submit"
                                variant="primary"
                                size="sm"
                                isLoading={busyAction === 'title'}
                                icon={<Check className="h-3.5 w-3.5" />}
                                label={tr('Speichern', 'Save')}
                              />
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                icon={<X className="h-3.5 w-3.5" />}
                                label={tr('Abbrechen', 'Cancel')}
                                onClick={() => setIsEditingTitle(false)}
                              />
                            </HStack>
                          </form>
                        ) : (
                          <div dir="auto" className="min-w-0 wl-break-anywhere">
                            <Heading level={1}>
                              {formatRecordingTitle(recording)}
                              {isOperator && (
                                <span className="inline-flex align-middle ms-1.5 wl-detail-actions">
                                  <IconButton
                                    variant="ghost"
                                    size="sm"
                                    label={tr('Titel bearbeiten', 'Edit title')}
                                    tooltip={tr('Titel bearbeiten', 'Edit title')}
                                    icon={<Edit3 className="h-3.5 w-3.5" />}
                                    onClick={() => {
                                      setTitleDraft(
                                        formatRecordingTitle(recording)
                                      );
                                      setIsEditingTitle(true);
                                    }}
                                  />
                                </span>
                              )}
                            </Heading>
                          </div>
                        )}
                        <HStack gap={2} vAlign="center" wrap="wrap">
                          <ProviderBadge provider={recording.provider} />
                          <StatusBadge
                            participation={recording.participation}
                            processing={recording.processing}
                            hasError={hasError}
                            isPaused={Boolean(recording.live_status?.paused)}
                            hasSpeech={
                              transcript.segments.length > 0 ||
                              sampleSec > 0 ||
                              timelineDurationSec > 0
                            }
                          />
                        </HStack>
                      </VStack>

                      <HStack
                        gap={1.5}
                        vAlign="center"
                        wrap="wrap"
                        className="md:shrink-0 wl-detail-actions"
                      >
                        <span id="copy-transcript-btn">
                          <Button
                            variant={
                              recording.processing === 'completed'
                                ? 'primary'
                                : 'secondary'
                            }
                            size="sm"
                            icon={
                              copiedTranscript ? (
                                <Check className="h-3.5 w-3.5 wl-copy-pop" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )
                            }
                            label={
                              copiedTranscript
                                ? tr('Markdown kopiert!', 'Markdown copied!')
                                : tr('Markdown kopieren', 'Copy Markdown')
                            }
                            onClick={handleCopyTranscript}
                          />
                        </span>

                        {isOperator && (
                          <span id="share-reader-link-btn">
                            <Button
                              variant="secondary"
                              size="sm"
                              isLoading={busyAction === 'share'}
                              icon={
                                copiedShareLink ? (
                                  <Check className="h-3.5 w-3.5 wl-copy-pop wl-text-accent" />
                                ) : (
                                  <Share2 className="h-3.5 w-3.5" />
                                )
                              }
                              label={
                                copiedShareLink
                                  ? tr('Link kopiert!', 'Link copied!')
                                  : tr('Teilen', 'Share')
                              }
                              onClick={handleShareReaderLink}
                            />
                          </span>
                        )}

                        <DropdownMenu
                          button={{
                            label: tr('Export', 'Export'),
                            variant: 'secondary',
                            size: 'sm',
                            icon: <Download className="h-3.5 w-3.5" />,
                          }}
                          items={[
                            {
                              id: 'md',
                              label: 'Markdown (.md)',
                              onClick: () => handleDownload('md'),
                            },
                            {
                              id: 'txt',
                              label: tr('Klartext (.txt)', 'Plain text (.txt)'),
                              onClick: () => handleDownload('txt'),
                            },
                            {
                              id: 'vtt',
                              label: 'WebVTT (.vtt)',
                              onClick: () => handleDownload('vtt'),
                            },
                            {
                              id: 'json',
                              label: 'JSON (.json)',
                              onClick: () => handleDownload('json'),
                            },
                          ]}
                        />

                        {isOperator && (
                          <>
                            {canCancel && (
                              <span id="cancel-rec-btn">
                                <Button
                                  variant="destructive"
                                  size="sm"
                                  isLoading={busyAction === 'cancel'}
                                  icon={<Square className="h-3.5 w-3.5" />}
                                  label={tr('Stopp', 'Stop')}
                                  onClick={() => setConfirmCancelOpen(true)}
                                />
                              </span>
                            )}
                            <span id="delete-rec-btn">
                              <MoreMenu
                                size="sm"
                                variant="secondary"
                                alignment="end"
                                label={tr('Weitere Aktionen', 'More actions')}
                                items={operatorMenuItems}
                              />
                            </span>
                          </>
                        )}
                      </HStack>
                    </div>

                    <span className="sr-only" aria-live="polite" aria-atomic="true">
                      {copiedTranscript
                        ? tr(
                            'Protokoll als Markdown in die Zwischenablage kopiert.',
                            'Protocol copied to clipboard as Markdown.'
                          )
                        : copiedShareLink
                          ? tr(
                              'Leselink in die Zwischenablage kopiert.',
                              'Read-only share link copied to clipboard.'
                            )
                          : ''}
                    </span>

                    {/* Compact session metadata without dangling separators */}
                    <HStack gap={2} vAlign="center" wrap="wrap">
                      <Text
                        type="supporting"
                        color="secondary"
                        hasTabularNumbers
                      >
                        {startFormatted}
                        {timelineDurationSec > 0
                          ? ` · ${formatDurationHuman(timelineDurationSec)}`
                          : ''}
                      </Text>

                      {isOperator && recording.participation !== 'ended' ? (
                        <div
                          id="recording-asr-language-switcher"
                          className="w-auto min-w-[13.5rem] max-w-full"
                          title={tr(
                            'Transkriptionssprache wechseln (wirkt auf laufende und neu verarbeitete Abschnitte)',
                            'Switch transcription language (applies to upcoming and reprocessed audio)'
                          )}
                        >
                          <Selector
                            size="sm"
                            label={tr(
                              'Transkriptionssprache',
                              'Transcription language'
                            )}
                            isLabelHidden
                            isDisabled={busyAction === 'language'}
                            options={buildAsrLanguageOptions(
                              lang,
                              transcript.language || recording.language || 'auto'
                            )}
                            value={
                              transcript.language || recording.language || 'auto'
                            }
                            onChange={handleSwitchAsrLanguage}
                          />
                        </div>
                      ) : (
                        <Token
                          size="sm"
                          color="gray"
                          icon={<Globe className="h-3 w-3" />}
                          label={formatAsrLanguageLabel(
                            transcript.language || recording.language || 'auto',
                            lang,
                            true
                          )}
                        />
                      )}

                      {transcript.detected_languages &&
                        transcript.detected_languages.length > 0 && (
                          <Text type="supporting" color="secondary">
                            {`${tr('Erkannt', 'Detected')}: ${transcript.detected_languages
                              .map((dl) =>
                                formatAsrLanguageLabel(dl, lang, true)
                              )
                              .join(', ')}`}
                          </Text>
                        )}

                      {transcript.calendar_link_synced_at && (
                        <Token
                          size="sm"
                          color="gray"
                          icon={<Link2 className="h-3 w-3" />}
                          label={tr(
                            'Im Kalender verlinkt',
                            'Linked in calendar'
                          )}
                        />
                      )}
                    </HStack>
                  </VStack>
                </div>

                <div className="sticky top-0 z-10 bg-[var(--color-background-surface)]">
                  <TabList
                    role="tablist"
                    aria-label={tr('Protokoll-Ansichten', 'Protocol views')}
                    size="md"
                    hasDivider
                    isFullBleed
                    value={activeTab}
                    onChange={(v) =>
                      setActiveTab(
                        v as 'transcript' | 'sources' | 'diagnostics'
                      )
                    }
                  >
                    <Tab
                      value="transcript"
                      panelId="protocol-tabpanel-transcript"
                      label={`${tr('Protokoll', 'Protocol')} (${transcript.segments?.length || 0})`}
                    />
                    <Tab
                      value="sources"
                      panelId="protocol-tabpanel-sources"
                      label={`${tr('Sprecher', 'Speakers')} (${transcript.sources_summary?.length || 0})`}
                    />
                    <Tab
                      value="diagnostics"
                      panelId="protocol-tabpanel-diagnostics"
                      label={
                        isOperator
                          ? tr('Diagnose', 'Diagnostics')
                          : tr('Datenschutz & Nachweis', 'Privacy & Proof')
                      }
                    />
                  </TabList>
                </div>

                <VStack gap={4}>
                  <MeetingStatusBanners
                    recording={recording}
                    transcript={transcript}
                    botName={botName}
                    lobbyTimeoutSeconds={instance.limits.lobbyTimeoutSeconds}
                    isOperator={isOperator}
                    isNormalEnd={isNormalEnd}
                    canRejoin={canRejoin}
                    reason={reason}
                    explanation={explanation}
                    actionError={actionError}
                    busyAction={busyAction}
                    dismissedCalendarScopeNotice={dismissedCalendarScopeNotice}
                    calendarConnections={calendarConnections}
                    onDismissActionError={() => setActionError(null)}
                    onDismissCalendarScopeNotice={() =>
                      setDismissedCalendarScopeNotice(true)
                    }
                    onRejoin={handleRejoin}
                    onReconnectCalendar={(provider) => {
                      void runExclusiveAction('reconnect-calendar', async () => {
                        await startCalendarOAuthConnect(provider, recording.id);
                      });
                    }}
                    onOpenCalendar={onOpenCalendar}
                  />

                  {activeTab === 'transcript' && (
                    <div
                      role="tabpanel"
                      id="protocol-tabpanel-transcript"
                    >
                      <TranscriptTab
                        recordingId={recording.id}
                        token={token}
                        isOperator={isOperator}
                        participation={recording.participation}
                        processing={recording.processing}
                        isPaused={Boolean(recording.live_status?.paused)}
                        timeOriginUtc={timeOriginUtc}
                        audioAvailable={Boolean(transcript.audio_available)}
                        summary={transcript.summary}
                        pinnedTemplateId={transcript.template_id ?? null}
                        summaryTemplates={summaryTemplates}
                        notes={transcript.notes ?? ''}
                        blendNotesInSummary={
                          transcript.blend_notes_in_summary ?? true
                        }
                        termReplacements={transcript.term_replacements}
                        segments={transcript.segments || []}
                        keyframes={transcript.keyframes ?? []}
                        focusKeyframeId={focusKeyframeId}
                        focusTimestampSeconds={focusTimestampSeconds}
                        focusSection={focusSection}
                        pauseWindows={transcript.pause_windows ?? []}
                        optedOutWindows={transcript.opted_out_windows ?? []}
                        sources={transcript.sources_summary || []}
                        selectedSourceFilter={selectedSourceFilter}
                        onSelectedSourceFilterChange={setSelectedSourceFilter}
                        onProtocolUpdated={onRefresh}
                        onOpenGlossary={onOpenGlossary}
                        onGlossaryUpdated={onGlossaryUpdated}
                      />
                    </div>
                  )}

                  {activeTab === 'sources' && (
                    <div
                      role="tabpanel"
                      id="protocol-tabpanel-sources"
                    >
                      <Suspense
                        fallback={
                          <div className="py-8 flex justify-center">
                            <LiveWaveform />
                          </div>
                        }
                      >
                        <SourcesTab
                          sources={transcript.sources_summary || []}
                          selectedSourceFilter={selectedSourceFilter}
                          onSelectSourceForTranscript={(sourceId) => {
                            setSelectedSourceFilter(
                              selectedSourceFilter === sourceId ? '' : sourceId
                            );
                            setActiveTab('transcript');
                          }}
                        />
                      </Suspense>
                    </div>
                  )}

                  {activeTab === 'diagnostics' && (
                    <div
                      role="tabpanel"
                      id="protocol-tabpanel-diagnostics"
                    >
                      <Suspense
                        fallback={
                          <div className="py-8 flex justify-center">
                            <LiveWaveform />
                          </div>
                        }
                      >
                        <DiagnosticsTab
                          recording={recording}
                          transcript={transcript}
                          isOperator={isOperator}
                          isAdmin={isAdmin}
                          onRetryMail={handleRetryMail}
                          retryingMail={busyAction === 'retry-mail'}
                        />
                      </Suspense>
                    </div>
                  )}
                </VStack>
              </VStack>
            </div>
          </LayoutContent>
        }
      />

      <AlertDialog
        isOpen={confirmCancelOpen}
        onOpenChange={setConfirmCancelOpen}
        title={tr('Aufzeichnung jetzt beenden?', 'Stop recording now?')}
        description={tr(
          'Der Zuhörer verlässt „{title}“ sofort. Bereits erfasste Redebeiträge bleiben vollständig erhalten.',
          'The assistant will leave “{title}” immediately. Already captured statements will be preserved.',
          { title: formatRecordingTitle(recording) }
        )}
        actionLabel={tr('Aufzeichnung beenden', 'Stop recording')}
        cancelLabel={tr('Weiter aufzeichnen', 'Keep recording')}
        actionVariant="destructive"
        isActionLoading={busyAction === 'cancel'}
        onAction={handleCancelConfirmed}
      />

      <Dialog
        isOpen={languageDialogOpen}
        onOpenChange={setLanguageDialogOpen}
        width={440}
      >
        <Layout
          height="auto"
          header={
            <DialogHeader
              title={tr('Transkriptionssprache', 'Transcription language')}
              subtitle={tr(
                'Ändert die hinterlegte Sprache für zukünftige oder erneut verarbeitete Abschnitte. Bestehende Segmente bleiben unverändert.',
                'Updates the configured language for upcoming or reprocessed audio. Existing segments remain unchanged.'
              )}
              onOpenChange={setLanguageDialogOpen}
            />
          }
          content={
            <LayoutContent>
              <VStack gap={3}>
                <Selector
                  label={tr('Sprache', 'Language')}
                  isDisabled={busyAction === 'language'}
                  options={buildAsrLanguageOptions(
                    lang,
                    transcript.language || recording.language || 'auto'
                  )}
                  value={transcript.language || recording.language || 'auto'}
                  onChange={async (val) => {
                    await handleSwitchAsrLanguage(val);
                    setLanguageDialogOpen(false);
                  }}
                />
                <HStack justify="end">
                  <Button
                    variant="secondary"
                    size="sm"
                    label={tr('Schließen', 'Close')}
                    onClick={() => setLanguageDialogOpen(false)}
                  />
                </HStack>
              </VStack>
            </LayoutContent>
          }
        />
      </Dialog>

      <Dialog
        isOpen={Boolean(manualCopyPayload)}
        onOpenChange={(open) => {
          if (!open) setManualCopyPayload(null);
        }}
        width={520}
      >
        {manualCopyPayload && (
          <Layout
            height="auto"
            header={
              <DialogHeader
                title={manualCopyPayload.title}
                subtitle={tr(
                  'Automatischer Zwischenablage-Zugriff ist in diesem Browser-Kontext nicht verfügbar. Bitte Inhalt markieren und kopieren (Strg+C / ⌘C).',
                  'Automatic clipboard access is unavailable in this browser context. Please select and copy the text below (Ctrl+C / ⌘C).'
                )}
                onOpenChange={(open) => {
                  if (!open) setManualCopyPayload(null);
                }}
              />
            }
            content={
              <LayoutContent>
                <VStack gap={3}>
                  {manualCopyPayload.multiline ? (
                    <textarea
                      readOnly
                      rows={8}
                      aria-label={manualCopyPayload.title}
                      value={manualCopyPayload.value}
                      onFocus={(e) => e.currentTarget.select()}
                      className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-background-surface)] px-3 py-2 text-[13px] font-mono text-[var(--color-text-primary)] wl-focus-accent"
                    />
                  ) : (
                    <input
                      type="text"
                      readOnly
                      aria-label={manualCopyPayload.title}
                      value={manualCopyPayload.value}
                      onFocus={(e) => e.currentTarget.select()}
                      className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-background-surface)] px-3 py-2 text-[13px] font-mono text-[var(--color-text-primary)] wl-focus-accent"
                    />
                  )}
                  <HStack justify="end">
                    <Button
                      variant="primary"
                      size="sm"
                      label={tr('Schließen', 'Close')}
                      onClick={() => setManualCopyPayload(null)}
                    />
                  </HStack>
                </VStack>
              </LayoutContent>
            }
          />
        )}
      </Dialog>

      <AlertDialog
        isOpen={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={tr(
          'Aufnahme unwiderruflich löschen?',
          'Permanently delete recording?'
        )}
        description={tr(
          'Möchten Sie „{title}“ inklusive aller Audiodaten und Transkriptsegmente dauerhaft löschen?',
          'Are you sure you want to permanently delete “{title}” including all audio tracks and transcript segments?',
          { title: formatRecordingTitle(recording) }
        )}
        actionLabel={tr('Dauerhaft löschen', 'Delete permanently')}
        cancelLabel={tr('Abbrechen', 'Cancel')}
        actionVariant="destructive"
        isActionLoading={busyAction === 'delete'}
        onAction={handleDeleteConfirmed}
      />
    </>
  );
}
