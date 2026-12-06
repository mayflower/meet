import { useEffect, useRef, useState } from 'react';
import { ChevronUp, RotateCcw, Send, Sparkles } from 'lucide-react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { askProtocolArchive } from '../api';
import { formatShortDate, translateStatic, useI18n, type UiLang } from '../i18n';
import type {
  ProtocolAskChunkKind,
  ProtocolAskCitation,
  ProtocolAskResponse,
} from '../types';

export interface AskProtocolBoxProps {
  token: string;
  recordingId?: string;
  providerFilter?: string;
  variant?: 'panel' | 'inline';
  onSelectCitation: (citation: ProtocolAskCitation) => void;
}

const CHUNK_KIND_LABELS: Record<
  ProtocolAskChunkKind,
  { de: string; en: string }
> = {
  decision: { de: 'Entscheidung', en: 'Decision' },
  action_item: { de: 'Aufgabe', en: 'Action item' },
  summary: { de: 'Zusammenfassung', en: 'Summary' },
  topic: { de: 'Thema', en: 'Topic' },
  notes: { de: 'Notizen', en: 'Notes' },
  slide: { de: 'Folie', en: 'Slide' },
  transcript: { de: 'Transkript', en: 'Transcript' },
};

function citationChipLabel(citation: ProtocolAskCitation, lang: UiLang): string {
  if (citation.timestamp) {
    return citation.timestamp;
  }
  const entry = CHUNK_KIND_LABELS[citation.chunk_kind];
  return entry ? translateStatic(entry.de, entry.en, undefined, lang) : citation.chunk_kind;
}

export function AskProtocolBox({
  token,
  recordingId,
  providerFilter,
  variant = 'panel',
  onSelectCitation,
}: AskProtocolBoxProps) {
  const { lang, tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [question, setQuestion] = useState('');
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!expanded) return;
    window.requestAnimationFrame(() => {
      panelRef.current?.querySelector('input')?.focus();
    });
  }, [expanded]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProtocolAskResponse | null>(null);

  const requestSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  const prevRecordingIdRef = useRef(recordingId);
  useEffect(() => {
    if (prevRecordingIdRef.current !== recordingId) {
      prevRecordingIdRef.current = recordingId;
    }
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightRef.current = false;
    requestSeqRef.current += 1;
    setLoading(false);
    setError(null);
    setResult(null);
    setQuestion('');
    setExpanded(false);
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      inFlightRef.current = false;
    };
  }, [recordingId]);

  const trimmedQuestion = question.trim();
  const canSubmit = !loading && trimmedQuestion.length >= 2;

  const handleReset = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightRef.current = false;
    requestSeqRef.current += 1;
    setLoading(false);
    setError(null);
    setResult(null);
    setQuestion('');
  };

  const handleSubmit = async () => {
    if (inFlightRef.current || !canSubmit || !token) return;
    inFlightRef.current = true;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = ++requestSeqRef.current;

    setLoading(true);
    setError(null);
    try {
      const payload: {
        question: string;
        recording_id?: string;
        provider?: string;
      } = { question: trimmedQuestion };
      if (recordingId) {
        payload.recording_id = recordingId;
      } else if (providerFilter) {
        payload.provider = providerFilter;
      }
      const res = await askProtocolArchive(token, payload, controller.signal);
      if (seq !== requestSeqRef.current || controller.signal.aborted) {
        return;
      }
      setResult(res);
    } catch (err) {
      if (seq !== requestSeqRef.current || controller.signal.aborted) {
        return;
      }
      setResult(null);
      const message =
        err instanceof Error && err.message
          ? err.message
          : tr(
              'Anfrage fehlgeschlagen. Bitte erneut versuchen.',
              'Request failed. Please try again.'
            );
      setError(message);
    } finally {
      if (seq === requestSeqRef.current) {
        inFlightRef.current = false;
        setLoading(false);
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    }
  };

  const toggleLabel = recordingId
    ? tr('Protokoll fragen…', 'Ask this protocol…')
    : tr('Archiv fragen…', 'Ask archive…');

  const headerTitle = recordingId
    ? tr('Protokoll fragen', 'Ask this protocol')
    : tr('Archiv fragen', 'Ask archive');

  if (!expanded) {
    return (
      <div
        className={
          variant === 'inline'
            ? 'flex items-center pb-3 border-b border-[var(--color-border)]'
            : 'flex items-center'
        }
        data-testid="ask-ai-toggle-btn"
      >
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={false}
          icon={<Sparkles className="h-3.5 w-3.5" />}
          label={toggleLabel}
          onClick={() => setExpanded(true)}
        />
      </div>
    );
  }

  const containerClass =
    variant === 'inline'
      ? 'pb-4 border-b border-[var(--color-border)]'
      : 'rounded-xl border border-[var(--color-border)] bg-[var(--color-background-surface)] p-4';

  return (
    <div
      ref={panelRef}
      className={containerClass}
      data-testid="ask-ai-panel"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          setExpanded(false);
        }
      }}
    >
      <VStack gap={3}>
        <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
          <HStack gap={2} vAlign="center">
            <Sparkles className="h-4 w-4 shrink-0 text-[var(--color-text-secondary)]" />
            <span className="whitespace-nowrap">
              <Text type="body" weight="semibold">
                {headerTitle}
              </Text>
            </span>
          </HStack>
          <HStack gap={1} vAlign="center">
            {result && (
              <Button
                variant="ghost"
                size="sm"
                icon={<RotateCcw className="h-3.5 w-3.5" />}
                label={tr('Zurücksetzen', 'Reset')}
                onClick={handleReset}
              />
            )}
            <div data-testid="ask-ai-toggle-btn">
              <Button
                variant="ghost"
                size="sm"
                icon={<ChevronUp className="h-3.5 w-3.5" />}
                label={tr('Ausblenden', 'Hide')}
                onClick={() => setExpanded(false)}
              />
            </div>
          </HStack>
        </HStack>

        <div className="flex flex-row gap-2 items-center">
          <div className="flex-1 min-w-0" data-testid="ask-ai-input">
            <TextInput
              size="sm"
              label={toggleLabel}
              isLabelHidden
              value={question}
              onChange={(val) => setQuestion(val.slice(0, 500))}
              onEnter={() => {
                void handleSubmit();
              }}
              hasClear
              placeholder={
                recordingId
                  ? tr(
                      'z. B. Wer übernimmt die Rollout-Checkliste?',
                      'e.g. Who owns the rollout checklist?'
                    )
                  : tr(
                      'z. B. Was haben wir zur Datenbank-Migration beschlossen?',
                      'e.g. What did we decide about the database migration?'
                    )
              }
            />
          </div>
          <div className="shrink-0" data-testid="ask-ai-submit-btn">
            <Button
              variant="primary"
              size="sm"
              icon={<Send className="h-3.5 w-3.5" />}
              label={tr('Fragen', 'Ask')}
              isLoading={loading}
              isDisabled={!canSubmit}
              onClick={() => {
                void handleSubmit();
              }}
            />
          </div>
        </div>

        {question.length >= 420 && (
          <Text type="supporting" color="secondary" hasTabularNumbers>
            {question.length}/500
          </Text>
        )}

        {error && (
          <Banner
            status="error"
            container="card"
            title={error}
            isDismissable
            onDismiss={() => setError(null)}
          />
        )}

        {result && (
          <section
            data-testid="ask-ai-result"
            aria-live="polite"
            className="pt-3 border-t border-[var(--color-border)]"
          >
            <VStack gap={2}>
              {result.status === 'indexing_pending' ? (
                <Text type="supporting" color="secondary">
                  {tr(
                    'Dieses Protokoll wird gerade für die Suche indexiert. Bitte in wenigen Sekunden erneut versuchen.',
                    'This protocol is still being indexed for search. Please try again in a few seconds.'
                  )}
                </Text>
              ) : result.status === 'no_evidence' ? (
                <Text type="supporting" color="secondary">
                  {tr(
                    'Keine ausreichenden Belege in den zugänglichen Protokollen gefunden.',
                    'No sufficient evidence found in accessible protocols.'
                  )}
                </Text>
              ) : (
                <>
                  <Text type="supporting" color="secondary">
                    {tr(
                      'KI-Antwort — anhand des Protokolls prüfen',
                      'AI-generated — verify against transcript'
                    )}
                  </Text>
                  <p
                    dir="auto"
                    className="m-0 max-w-[72ch] text-[14px] leading-relaxed text-[var(--color-text-primary)] whitespace-pre-wrap wl-break-anywhere"
                  >
                    {result.answer}
                  </p>
                  {result.citations.length > 0 && (
                    <div className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
                      {result.citations.map((citation, idx) => {
                        const dateLabel = formatShortDate(
                          citation.recording_starts_at,
                          lang
                        );
                        return (
                          <button
                            key={`${citation.recording_id}-${citation.chunk_kind}-${citation.offset_seconds ?? idx}-${idx}`}
                            type="button"
                            data-testid="ask-ai-citation"
                            onClick={() => onSelectCitation(citation)}
                            className="w-full text-start px-2 py-2.5 -mx-2 rounded-md hover:bg-[var(--color-background-muted)] transition-colors cursor-pointer"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="wl-citation-chip">
                                {citationChipLabel(citation, lang)}
                              </span>
                              {!recordingId && (
                                <span
                                  dir="auto"
                                  className="text-[12px] font-semibold text-[var(--color-text-primary)] wl-break-anywhere"
                                >
                                  {citation.recording_title}
                                </span>
                              )}
                              {!recordingId && dateLabel && (
                                <span className="text-[11px] text-[var(--color-text-secondary)]">
                                  · {dateLabel}
                                </span>
                              )}
                              {citation.speaker_label && (
                                <span
                                  dir="auto"
                                  className="text-[12px] font-medium text-[var(--color-text-secondary)] wl-break-anywhere"
                                >
                                  {citation.speaker_label}
                                </span>
                              )}
                            </div>
                            <p
                              dir="auto"
                              className="m-0 mt-1 text-[12px] text-[var(--color-text-secondary)] truncate"
                            >
                              {citation.excerpt}
                            </p>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              )}

              {(result.scanned_capped || result.lexical_only) && (
                <Text type="supporting" color="secondary">
                  {result.scanned_capped
                    ? tr(
                        'Hinweis: Sehr großes Archiv — die semantische Suche wurde auf die neuesten 20.000 Abschnitte begrenzt.',
                        'Note: Large archive — semantic search was capped to the newest 20,000 chunks.'
                      )
                    : tr(
                        'Hinweis: Lokale Embeddings nicht verfügbar — Antwort basiert auf Volltextsuche.',
                        'Note: Local embeddings unavailable — answer is based on full-text search only.'
                      )}
                </Text>
              )}
            </VStack>
          </section>
        )}
      </VStack>
    </div>
  );
}
