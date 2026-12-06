import type React from 'react';
import { ChevronDown, ChevronUp, FileText, Sparkles } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { useI18n } from '../i18n';
import type { ParticipationState } from '../types';

export interface ProtocolNotesSectionProps {
  notesSectionRef: React.RefObject<HTMLElement | null>;
  notesFocusedRef: React.MutableRefObject<boolean>;
  notesDraftRef: React.MutableRefObject<string>;
  lastSavedNotesRef: React.MutableRefObject<string>;
  isOperator: boolean;
  participation: ParticipationState;
  notes: string;
  notesDraft: string;
  notesExpanded: boolean;
  notesSaveState: 'idle' | 'saving' | 'saved' | 'error';
  llmSummaryEnabled: boolean;
  blendNotes: boolean;
  savingBlendToggle: boolean;
  hasSegments: boolean;
  notesDirtySinceSummary: boolean;
  hasSummary: boolean;
  generatingSummary: boolean;
  onExpand: () => void;
  onCollapse: () => void;
  onNotesChange: (value: string) => void;
  onSaveNotesNow: (value: string) => Promise<boolean>;
  onToggleBlendNotes: (next: boolean) => void;
  onGenerateSummary: () => void;
}

export function ProtocolNotesSection({
  notesSectionRef,
  notesFocusedRef,
  notesDraftRef,
  lastSavedNotesRef,
  isOperator,
  participation,
  notes,
  notesDraft,
  notesExpanded,
  notesSaveState,
  llmSummaryEnabled,
  blendNotes,
  savingBlendToggle,
  hasSegments,
  notesDirtySinceSummary,
  hasSummary,
  generatingSummary,
  onExpand,
  onCollapse,
  onNotesChange,
  onSaveNotesNow,
  onToggleBlendNotes,
  onGenerateSummary,
}: ProtocolNotesSectionProps) {
  const { tr } = useI18n();

  if (!isOperator && notes.trim().length === 0) {
    return null;
  }

  const hasPopulatedNotes = notesDraft.trim().length > 0 || notes.trim().length > 0;

  return (
    <section
      id="protocol-notes"
      ref={notesSectionRef}
      data-testid="protocol-notes-section"
      className="pb-4 border-b border-[var(--color-border)]"
    >
      {isOperator && !notesExpanded && notesDraft.trim().length === 0 ? (
        <HStack justify="between" vAlign="center" gap={2}>
          <Button
            variant="ghost"
            size="sm"
            icon={<FileText className="h-3.5 w-3.5" />}
            label={
              participation === 'capturing'
                ? tr(
                    'Live-Notizen für KI-Zusammenfassung hinzufügen…',
                    'Add live notes to guide AI summary…'
                  )
                : tr('Notizen hinzufügen…', 'Add notes…')
            }
            onClick={onExpand}
          />
        </HStack>
      ) : !notesExpanded && hasPopulatedNotes ? (
        <VStack gap={1}>
          <HStack justify="between" vAlign="center" gap={2}>
            <HStack gap={2} vAlign="center">
              <Heading level={3}>{tr('Notizen', 'Notes')}</Heading>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={false}
                icon={<ChevronDown className="h-3.5 w-3.5" />}
                label={tr('Anzeigen', 'Expand')}
                onClick={onExpand}
              />
            </HStack>
          </HStack>
          <div dir="auto" className="max-w-[62ch]">
            <Text type="supporting" color="secondary" maxLines={1}>
              {(isOperator ? notesDraft : notes).trim()}
            </Text>
          </div>
        </VStack>
      ) : (
        <VStack gap={2}>
          <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
            <HStack gap={2} vAlign="center">
              <Heading level={3}>{tr('Notizen', 'Notes')}</Heading>
              {hasPopulatedNotes && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-expanded={true}
                  icon={<ChevronUp className="h-3.5 w-3.5" />}
                  label={tr('Einklappen', 'Collapse')}
                  onClick={onCollapse}
                />
              )}
              {isOperator && notesSaveState === 'saving' && (
                <Text type="supporting" color="secondary">
                  {tr('Speichert…', 'Saving…')}
                </Text>
              )}
              {isOperator && notesSaveState === 'saved' && (
                <Text type="supporting" color="secondary">
                  {tr('Gespeichert', 'Saved')}
                </Text>
              )}
              {isOperator && notesSaveState === 'error' && (
                <HStack gap={1.5} vAlign="center">
                  <span className="text-[13px] font-medium wl-warn-text">
                    {tr('Speichern fehlgeschlagen', 'Save failed')}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    label={tr('Erneut versuchen', 'Retry')}
                    onClick={() => void onSaveNotesNow(notesDraftRef.current)}
                  />
                </HStack>
              )}
            </HStack>

            {isOperator && (
              <HStack gap={2} vAlign="center" wrap="wrap">
                {llmSummaryEnabled && (
                  <div data-testid="blend-notes-switch">
                    <Switch
                      size="sm"
                      value={blendNotes}
                      isDisabled={savingBlendToggle}
                      label={tr(
                        'In KI-Zusammenfassung einbeziehen',
                        'Use notes to guide summary'
                      )}
                      onChange={onToggleBlendNotes}
                    />
                  </div>
                )}
                {llmSummaryEnabled &&
                  hasSegments &&
                  ((hasSummary && notesDirtySinceSummary) ||
                    (!hasSummary &&
                      participation === 'capturing' &&
                      notesDraft.trim().length > 0)) && (
                    <Button
                      variant="secondary"
                      size="sm"
                      isLoading={generatingSummary}
                      icon={<Sparkles className="h-3.5 w-3.5" />}
                      label={
                        hasSummary
                          ? tr(
                              'Zusammenfassung aktualisieren',
                              'Regenerate summary'
                            )
                          : tr('KI-Zusammenfassung', 'AI summary')
                      }
                      onClick={onGenerateSummary}
                    />
                  )}
              </HStack>
            )}
          </HStack>

          {isOperator ? (
            <textarea
              id="protocol-notes-textarea"
              aria-label={tr('Meeting-Notizen', 'Meeting notes')}
              data-testid="protocol-notes-textarea"
              rows={4}
              dir="auto"
              maxLength={20000}
              value={notesDraft}
              onFocus={() => {
                notesFocusedRef.current = true;
              }}
              onBlur={(e) => {
                notesFocusedRef.current = false;
                void onSaveNotesNow(notesDraftRef.current);
                const stayedInside =
                  e.relatedTarget instanceof Node &&
                  Boolean(notesSectionRef.current?.contains(e.relatedTarget));
                if (
                  !stayedInside &&
                  notesDraftRef.current.trim().length === 0 &&
                  lastSavedNotesRef.current.trim().length === 0
                ) {
                  onCollapse();
                }
              }}
              onChange={(e) => onNotesChange(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void onSaveNotesNow(notesDraftRef.current);
                }
              }}
              placeholder={tr(
                'Eigene Stichpunkte oder Schwerpunkte notieren (Markdown) — fließen optional als Fokus-Anker in die KI-Zusammenfassung ein…',
                'Jot down shorthand bullets or focus points (Markdown) — optionally guides the AI summary…'
              )}
              className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-background-surface)] px-3 py-2 text-[16px] md:text-[14px] leading-relaxed text-[var(--color-text-primary)] wl-focus-accent"
            />
          ) : (
            <div
              dir="auto"
              className="max-w-[62ch] whitespace-pre-wrap wl-break-anywhere"
            >
              <Text type="body" color="primary">
                {notes}
              </Text>
            </div>
          )}
        </VStack>
      )}
    </section>
  );
}
