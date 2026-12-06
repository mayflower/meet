import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Edit3,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { formatWallClockTime } from '../api';
import { useI18n } from '../i18n';
import type {
  ParticipationState,
  ProtocolSummary,
  SummaryTemplateItem,
} from '../types';

export interface DecisionDraftRow {
  text: string;
  timestamp: string;
  offset_seconds?: number;
}

export interface TopicDraftRow {
  title: string;
  details: string;
  timestamp: string;
  offset_seconds?: number;
}

export interface ActionItemDraftRow {
  owner: string;
  task: string;
  due: string;
  timestamp: string;
  offset_seconds?: number;
}

export interface ProtocolSummarySectionProps {
  summary?: ProtocolSummary | null;
  participation?: ParticipationState;
  isOperator: boolean;
  hasSegments: boolean;
  llmSummaryEnabled: boolean;
  summaryTemplates: SummaryTemplateItem[];
  effectiveSelectedTemplateId: string;
  generatingSummary: boolean;
  editingSummary: boolean;
  savingSummary: boolean;
  summaryDraft: string;
  decisionsDraft: DecisionDraftRow[];
  topicsDraft: TopicDraftRow[];
  actionItemsDraft: ActionItemDraftRow[];
  timeOriginUtc?: string | null;
  onSelectTemplate: (templateId: string) => void;
  onGenerateSummary: () => void;
  onStartEditSummary: () => void;
  onCancelEditSummary: () => void;
  onSaveSummaryDraft: () => void;
  onSummaryDraftChange: (value: string) => void;
  onDecisionsDraftChange: React.Dispatch<
    React.SetStateAction<DecisionDraftRow[]>
  >;
  onTopicsDraftChange: React.Dispatch<React.SetStateAction<TopicDraftRow[]>>;
  onActionItemsDraftChange: React.Dispatch<
    React.SetStateAction<ActionItemDraftRow[]>
  >;
  onJumpToOffset: (offsetSeconds?: number, timestamp?: string) => void;
}

export function ProtocolSummarySection({
  summary,
  participation,
  isOperator,
  hasSegments,
  llmSummaryEnabled,
  summaryTemplates,
  effectiveSelectedTemplateId,
  generatingSummary,
  editingSummary,
  savingSummary,
  summaryDraft,
  decisionsDraft,
  topicsDraft,
  actionItemsDraft,
  timeOriginUtc,
  onSelectTemplate,
  onGenerateSummary,
  onStartEditSummary,
  onCancelEditSummary,
  onSaveSummaryDraft,
  onSummaryDraftChange,
  onDecisionsDraftChange,
  onTopicsDraftChange,
  onActionItemsDraftChange,
  onJumpToOffset,
}: ProtocolSummarySectionProps) {
  const { tr } = useI18n();
  const [summaryCollapsed, setSummaryCollapsed] = useState(false);
  const [confirmRegenerateOpen, setConfirmRegenerateOpen] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [removedRowUndo, setRemovedRowUndo] = useState<
    | { kind: 'decision'; index: number; row: DecisionDraftRow }
    | { kind: 'topic'; index: number; row: TopicDraftRow }
    | { kind: 'action'; index: number; row: ActionItemDraftRow }
    | null
  >(null);
  const initialDraftSnapshotRef = useRef<string>('');
  const wasEditingRef = useRef(false);
  const currentDraftSnapshot = editingSummary
    ? JSON.stringify({
        summaryDraft,
        decisionsDraft,
        topicsDraft,
        actionItemsDraft,
      })
    : '';
  if (editingSummary && !wasEditingRef.current) {
    initialDraftSnapshotRef.current = currentDraftSnapshot;
  }
  wasEditingRef.current = editingSummary;

  useEffect(() => {
    if (editingSummary) {
      setRemovedRowUndo(null);
    }
  }, [editingSummary]);

  const isDraftDirty = () =>
    editingSummary && currentDraftSnapshot !== initialDraftSnapshotRef.current;

  const requestCancelEdit = () => {
    if (isDraftDirty()) {
      setConfirmDiscardOpen(true);
      return;
    }
    setRemovedRowUndo(null);
    onCancelEditSummary();
  };

  const handleUndoRemovedRow = () => {
    if (!removedRowUndo) return;
    const undo = removedRowUndo;
    setRemovedRowUndo(null);
    if (undo.kind === 'decision') {
      onDecisionsDraftChange((prev) => {
        const next = [...prev];
        next.splice(Math.min(undo.index, next.length), 0, undo.row);
        return next;
      });
    } else if (undo.kind === 'topic') {
      onTopicsDraftChange((prev) => {
        const next = [...prev];
        next.splice(Math.min(undo.index, next.length), 0, undo.row);
        return next;
      });
    } else {
      onActionItemsDraftChange((prev) => {
        const next = [...prev];
        next.splice(Math.min(undo.index, next.length), 0, undo.row);
        return next;
      });
    }
  };

  useEffect(() => {
    if (!editingSummary) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [editingSummary]);

  if (!summary && !(isOperator && hasSegments)) {
    return null;
  }

  if (participation === 'capturing' && !summary && !editingSummary) {
    return null;
  }

  return (
    <section
      id="protocol-summary"
      className="pb-4 border-b border-[var(--color-border)]"
    >
      <VStack gap={3}>
        <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <Heading level={2}>{tr('Zusammenfassung', 'Summary')}</Heading>
            {summary && !editingSummary && (
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={!summaryCollapsed}
                icon={
                  summaryCollapsed ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronUp className="h-3.5 w-3.5" />
                  )
                }
                label={
                  summaryCollapsed
                    ? tr('Anzeigen', 'Expand')
                    : tr('Einklappen', 'Collapse')
                }
                onClick={() => setSummaryCollapsed((v) => !v)}
              />
            )}
            {summary?.template_name &&
              summary.template_id &&
              summary.template_id !== 'default' &&
              !(
                isOperator &&
                !editingSummary &&
                llmSummaryEnabled &&
                hasSegments &&
                summaryTemplates.length > 0
              ) && (
                <Token size="sm" color="gray" label={summary.template_name} />
              )}
          </HStack>

          {isOperator && !editingSummary && (
            <HStack gap={1.5} vAlign="center" wrap="wrap">
              {llmSummaryEnabled &&
                hasSegments &&
                summaryTemplates.length > 0 && (
                  <div
                    className="w-full sm:w-48 max-w-full"
                    data-testid="summary-template-selector"
                  >
                    <Selector
                      size="sm"
                      label={tr('Vorlage', 'Template')}
                      isLabelHidden
                      isDisabled={generatingSummary}
                      value={effectiveSelectedTemplateId}
                      onChange={onSelectTemplate}
                      options={[
                        {
                          value: '__auto__',
                          label: tr('Automatisch / Serie', 'Auto / Series'),
                        },
                        ...summaryTemplates.map((tpl) => ({
                          value: tpl.id,
                          label: tpl.name,
                        })),
                      ]}
                    />
                  </div>
                )}
              {llmSummaryEnabled && hasSegments && (
                <div data-testid="regenerate-summary-btn">
                  <Button
                    variant={summary ? 'ghost' : 'secondary'}
                    size="sm"
                    isLoading={generatingSummary}
                    icon={<Sparkles className="h-3.5 w-3.5" />}
                    label={
                      summary
                        ? tr('Neu erstellen', 'Regenerate')
                        : tr('KI-Zusammenfassung', 'AI summary')
                    }
                    onClick={() => {
                      if (summary) {
                        setConfirmRegenerateOpen(true);
                      } else {
                        onGenerateSummary();
                      }
                    }}
                  />
                </div>
              )}
              <Button
                variant="ghost"
                size="sm"
                icon={<Edit3 className="h-3.5 w-3.5" />}
                label={
                  summary
                    ? tr('Bearbeiten', 'Edit')
                    : tr('Manuell anlegen', 'Add manually')
                }
                onClick={onStartEditSummary}
              />
            </HStack>
          )}
        </HStack>

        {editingSummary ? (
          <div
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                requestCancelEdit();
              }
            }}
          >
          <VStack gap={3}>
            {removedRowUndo && (
              <Banner
                status="info"
                container="card"
                title={tr('Eintrag entfernt.', 'Item removed.')}
                endContent={
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<RotateCcw className="h-3.5 w-3.5" />}
                    label={tr('Rückgängig', 'Undo')}
                    onClick={handleUndoRemovedRow}
                  />
                }
                isDismissable
                onDismiss={() => setRemovedRowUndo(null)}
              />
            )}
            <VStack gap={1}>
              <label
                htmlFor="summary-overview-textarea"
                className="text-[13px] font-semibold text-[var(--color-text-secondary)]"
              >
                {tr('Überblick', 'Overview')}
              </label>
              <textarea
                id="summary-overview-textarea"
                rows={3}
                dir="auto"
                value={summaryDraft}
                onChange={(e) => onSummaryDraftChange(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    onSaveSummaryDraft();
                  }
                }}
                placeholder={tr(
                  'Prägnante Zusammenfassung des Gesprächs…',
                  'Concise executive summary…'
                )}
                className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-background-surface)] px-3 py-2 text-[16px] md:text-[14px] leading-relaxed text-[var(--color-text-primary)] wl-focus-accent"
              />
            </VStack>

            <VStack gap={2}>
              <HStack justify="between" vAlign="center">
                <Text type="supporting" weight="semibold" color="secondary">
                  {tr('Entscheidungen', 'Decisions')}
                </Text>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Plus className="h-3.5 w-3.5" />}
                  label={tr('Entscheidung hinzufügen', 'Add decision')}
                  onClick={() =>
                    onDecisionsDraftChange((prev) => [
                      ...prev,
                      { text: '', timestamp: '' },
                    ])
                  }
                />
              </HStack>

              {decisionsDraft.map((dec, idx) => (
                <div
                  key={idx}
                  className="grid grid-cols-1 gap-2 sm:grid-cols-12 items-center"
                >
                  <div className="sm:col-span-9">
                    <TextInput
                      label={tr('Entscheidung', 'Decision')}
                      isLabelHidden
                      size="sm"
                      value={dec.text}
                      onChange={(val) =>
                        onDecisionsDraftChange((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, text: val } : row
                          )
                        )
                      }
                      placeholder={tr(
                        'Getroffener Beschluss…',
                        'Agreed decision…'
                      )}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <TextInput
                      label={tr('Zeitstempel', 'Timestamp')}
                      isLabelHidden
                      size="sm"
                      value={dec.timestamp}
                      onChange={(val) =>
                        onDecisionsDraftChange((prev) =>
                          prev.map((row, i) =>
                            i === idx
                              ? {
                                  ...row,
                                  timestamp: val,
                                  offset_seconds: undefined,
                                }
                              : row
                          )
                        )
                      }
                      placeholder="HH:MM:SS"
                    />
                  </div>
                  <div className="sm:col-span-1 flex justify-end">
                    <IconButton
                      variant="ghost"
                      size="sm"
                      label={tr('Entfernen', 'Remove')}
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={() => {
                        setRemovedRowUndo({
                          kind: 'decision',
                          index: idx,
                          row: dec,
                        });
                        onDecisionsDraftChange((prev) =>
                          prev.filter((_, i) => i !== idx)
                        );
                      }}
                    />
                  </div>
                </div>
              ))}
            </VStack>

            <VStack gap={2}>
              <HStack justify="between" vAlign="center">
                <Text type="supporting" weight="semibold" color="secondary">
                  {tr('Besprochene Themen', 'Topics')}
                </Text>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Plus className="h-3.5 w-3.5" />}
                  label={tr('Thema hinzufügen', 'Add topic')}
                  onClick={() =>
                    onTopicsDraftChange((prev) => [
                      ...prev,
                      { title: '', details: '', timestamp: '' },
                    ])
                  }
                />
              </HStack>

              {topicsDraft.map((topic, idx) => (
                <div
                  key={idx}
                  className="grid grid-cols-1 gap-2 sm:grid-cols-12 items-center"
                >
                  <div className="sm:col-span-3">
                    <TextInput
                      label={tr('Thema', 'Topic')}
                      isLabelHidden
                      size="sm"
                      value={topic.title}
                      onChange={(val) =>
                        onTopicsDraftChange((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, title: val } : row
                          )
                        )
                      }
                      placeholder={tr('Thema', 'Topic')}
                    />
                  </div>
                  <div className="sm:col-span-6">
                    <TextInput
                      label={tr('Ergebnis', 'Details')}
                      isLabelHidden
                      size="sm"
                      value={topic.details}
                      onChange={(val) =>
                        onTopicsDraftChange((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, details: val } : row
                          )
                        )
                      }
                      placeholder={tr(
                        'Inhalte / Ergebnis',
                        'Discussion / outcome'
                      )}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <TextInput
                      label={tr('Zeitstempel', 'Timestamp')}
                      isLabelHidden
                      size="sm"
                      value={topic.timestamp}
                      onChange={(val) =>
                        onTopicsDraftChange((prev) =>
                          prev.map((row, i) =>
                            i === idx
                              ? {
                                  ...row,
                                  timestamp: val,
                                  offset_seconds: undefined,
                                }
                              : row
                          )
                        )
                      }
                      placeholder="HH:MM:SS"
                    />
                  </div>
                  <div className="sm:col-span-1 flex justify-end">
                    <IconButton
                      variant="ghost"
                      size="sm"
                      label={tr('Entfernen', 'Remove')}
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={() => {
                        setRemovedRowUndo({
                          kind: 'topic',
                          index: idx,
                          row: topic,
                        });
                        onTopicsDraftChange((prev) =>
                          prev.filter((_, i) => i !== idx)
                        );
                      }}
                    />
                  </div>
                </div>
              ))}
            </VStack>

            <VStack gap={2}>
              <HStack justify="between" vAlign="center">
                <Text type="supporting" weight="semibold" color="secondary">
                  {tr('Aufgaben', 'Action Items')}
                </Text>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Plus className="h-3.5 w-3.5" />}
                  label={tr('Aufgabe hinzufügen', 'Add item')}
                  onClick={() =>
                    onActionItemsDraftChange((prev) => [
                      ...prev,
                      { owner: 'Team', task: '', due: '', timestamp: '' },
                    ])
                  }
                />
              </HStack>

              {actionItemsDraft.map((item, idx) => (
                <div
                  key={idx}
                  className="grid grid-cols-1 gap-2 sm:grid-cols-12 items-center"
                >
                  <div className="sm:col-span-3">
                    <TextInput
                      label={tr('Person', 'Owner')}
                      isLabelHidden
                      size="sm"
                      value={item.owner}
                      onChange={(val) =>
                        onActionItemsDraftChange((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, owner: val } : row
                          )
                        )
                      }
                      placeholder={tr('Person / Team', 'Owner / Team')}
                    />
                  </div>
                  <div className="sm:col-span-4">
                    <TextInput
                      label={tr('Aufgabe', 'Task')}
                      isLabelHidden
                      size="sm"
                      value={item.task}
                      onChange={(val) =>
                        onActionItemsDraftChange((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, task: val } : row
                          )
                        )
                      }
                      placeholder={tr('Aufgabe', 'Task')}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <TextInput
                      label={tr('Fällig', 'Due')}
                      isLabelHidden
                      size="sm"
                      value={item.due}
                      onChange={(val) =>
                        onActionItemsDraftChange((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, due: val } : row
                          )
                        )
                      }
                      placeholder={tr('Frist', 'Due')}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <TextInput
                      label={tr('Zeitstempel', 'Timestamp')}
                      isLabelHidden
                      size="sm"
                      value={item.timestamp}
                      onChange={(val) =>
                        onActionItemsDraftChange((prev) =>
                          prev.map((row, i) =>
                            i === idx
                              ? {
                                  ...row,
                                  timestamp: val,
                                  offset_seconds: undefined,
                                }
                              : row
                          )
                        )
                      }
                      placeholder="HH:MM:SS"
                    />
                  </div>
                  <div className="sm:col-span-1 flex justify-end">
                    <IconButton
                      variant="ghost"
                      size="sm"
                      label={tr('Entfernen', 'Remove')}
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={() => {
                        setRemovedRowUndo({
                          kind: 'action',
                          index: idx,
                          row: item,
                        });
                        onActionItemsDraftChange((prev) =>
                          prev.filter((_, i) => i !== idx)
                        );
                      }}
                    />
                  </div>
                </div>
              ))}
            </VStack>

            <HStack gap={2} justify="end">
              <Button
                variant="secondary"
                size="sm"
                icon={<X className="h-3.5 w-3.5" />}
                label={tr('Abbrechen', 'Cancel')}
                onClick={requestCancelEdit}
              />
              <Button
                variant="primary"
                size="sm"
                isLoading={savingSummary}
                icon={<Check className="h-3.5 w-3.5" />}
                label={tr('Speichern', 'Save')}
                onClick={onSaveSummaryDraft}
              />
            </HStack>
          </VStack>
          </div>
        ) : summary ? (
          summaryCollapsed ? null : (
          <VStack gap={3}>
            {summary.summary && (
              <div dir="auto" className="max-w-[62ch] wl-break-anywhere">
                <Text type="body" color="primary">
                  {summary.summary}
                </Text>
              </div>
            )}

            {summary.decisions && summary.decisions.length > 0 && (
              <VStack gap={1.5}>
                <Heading level={3}>{tr('Entscheidungen', 'Decisions')}</Heading>
                <VStack gap={1}>
                  {summary.decisions.map((dec, idx) => {
                    const citeLbl =
                      dec.timestamp ||
                      (dec.offset_seconds != null
                        ? formatWallClockTime(dec.offset_seconds, timeOriginUtc)
                        : '');
                    return (
                      <HStack
                        key={idx}
                        gap={2}
                        vAlign="start"
                        className="max-w-[62ch]"
                      >
                        <Check className="h-4 w-4 shrink-0 mt-0.5 wl-text-accent" />
                        <div dir="auto" className="min-w-0 flex-1 wl-break-anywhere">
                          <Text type="supporting" color="primary">
                            {dec.text}
                            {citeLbl ? (
                              <>
                                {' '}
                                <button
                                  type="button"
                                  className="wl-citation-chip wl-citation-chip--inline"
                                  onClick={() =>
                                    onJumpToOffset(
                                      dec.offset_seconds,
                                      dec.timestamp
                                    )
                                  }
                                  title={tr(
                                    'Zur belegenden Stelle im Protokoll springen',
                                    'Jump to cited source in transcript'
                                  )}
                                >
                                  {citeLbl}
                                </button>
                              </>
                            ) : null}
                          </Text>
                        </div>
                      </HStack>
                    );
                  })}
                </VStack>
              </VStack>
            )}

            {summary.topics && summary.topics.length > 0 && (
              <VStack gap={1.5}>
                {summary.decisions && summary.decisions.length > 0 && (
                  <Heading level={3}>
                    {tr('Besprochene Themen', 'Topics')}
                  </Heading>
                )}
                <ul className="m-0 list-disc ps-5 space-y-1.5 max-w-[62ch] text-[14px] leading-relaxed text-[var(--color-text-secondary)] wl-break-anywhere">
                  {summary.topics.map((t, idx) => {
                    const citeLbl =
                      t.timestamp ||
                      (t.offset_seconds != null
                        ? formatWallClockTime(t.offset_seconds, timeOriginUtc)
                        : '');
                    return (
                      <li key={idx}>
                        <span dir="auto">
                          {t.title && (
                            <strong className="font-semibold text-[var(--color-text-primary)]">
                              {t.title}
                            </strong>
                          )}
                          {t.title && t.details ? ' — ' : ''}
                          {t.details}
                          {citeLbl ? (
                            <>
                              {' '}
                              <button
                                type="button"
                                className="wl-citation-chip wl-citation-chip--inline"
                                onClick={() =>
                                  onJumpToOffset(t.offset_seconds, t.timestamp)
                                }
                                title={tr(
                                  'Zur belegenden Stelle im Protokoll springen',
                                  'Jump to cited source in transcript'
                                )}
                              >
                                {citeLbl}
                              </button>
                            </>
                          ) : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </VStack>
            )}

            {summary.action_items && summary.action_items.length > 0 && (
              <VStack gap={1.5}>
                {((summary.decisions && summary.decisions.length > 0) ||
                  (summary.topics && summary.topics.length > 0)) && (
                  <Heading level={3}>{tr('Aufgaben', 'Action Items')}</Heading>
                )}
                <VStack gap={1}>
                  {summary.action_items.map((item, idx) => {
                    const citeLbl =
                      item.timestamp ||
                      (item.offset_seconds != null
                        ? formatWallClockTime(
                            item.offset_seconds,
                            timeOriginUtc
                          )
                        : '');
                    return (
                      <HStack
                        key={idx}
                        gap={2}
                        vAlign="start"
                        className="max-w-[62ch]"
                      >
                        <CheckSquare className="h-4 w-4 shrink-0 mt-0.5 wl-text-accent" />
                        <div dir="auto" className="min-w-0 flex-1 wl-break-anywhere">
                          <Text type="supporting" color="primary">
                            <strong className="font-semibold">
                              {item.owner}:
                            </strong>{' '}
                            {item.task}
                            {item.due ? (
                              <span className="text-[var(--color-text-secondary)]">
                                {' '}
                                ({item.due})
                              </span>
                            ) : null}
                            {citeLbl ? (
                              <>
                                {' '}
                                <button
                                  type="button"
                                  className="wl-citation-chip wl-citation-chip--inline"
                                  onClick={() =>
                                    onJumpToOffset(
                                      item.offset_seconds,
                                      item.timestamp
                                    )
                                  }
                                  title={tr(
                                    'Zur belegenden Stelle im Protokoll springen',
                                    'Jump to cited source in transcript'
                                  )}
                                >
                                  {citeLbl}
                                </button>
                              </>
                            ) : null}
                          </Text>
                        </div>
                      </HStack>
                    );
                  })}
                </VStack>
              </VStack>
            )}
          </VStack>
          )
        ) : (
          <Text type="supporting" color="secondary">
            {tr('Noch keine Zusammenfassung hinterlegt.', 'No summary added yet.')}
          </Text>
        )}
      </VStack>
      <AlertDialog
        isOpen={confirmRegenerateOpen}
        onOpenChange={setConfirmRegenerateOpen}
        title={tr(
          'Zusammenfassung neu erstellen?',
          'Regenerate summary?'
        )}
        description={tr(
          'Die bestehende Zusammenfassung inklusive eventueller manueller Anpassungen an Entscheidungen, Themen und Aufgaben wird durch eine neu generierte Fassung ersetzt.',
          'The existing summary, including any manual edits to decisions, topics, and action items, will be replaced with a newly generated version.'
        )}
        actionLabel={tr('Neu erstellen', 'Regenerate')}
        cancelLabel={tr('Abbrechen', 'Cancel')}
        actionVariant="destructive"
        isActionLoading={generatingSummary}
        onAction={() => {
          setConfirmRegenerateOpen(false);
          onGenerateSummary();
        }}
      />
      <AlertDialog
        isOpen={confirmDiscardOpen}
        onOpenChange={setConfirmDiscardOpen}
        title={tr(
          'Ungespeicherte Änderungen verwerfen?',
          'Discard unsaved changes?'
        )}
        description={tr(
          'Ihre Änderungen an der Zusammenfassung wurden noch nicht gespeichert.',
          'Your edits to the summary have not been saved yet.'
        )}
        actionLabel={tr('Änderungen verwerfen', 'Discard changes')}
        cancelLabel={tr('Weiter bearbeiten', 'Keep editing')}
        actionVariant="destructive"
        onAction={() => {
          setConfirmDiscardOpen(false);
          setRemovedRowUndo(null);
          onCancelEditSummary();
        }}
      />
    </section>
  );
}
