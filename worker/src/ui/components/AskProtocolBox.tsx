import { useEffect, useRef, useState } from 'react';
import { ChevronUp, Send, Sparkles } from 'lucide-react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { askProtocolArchive } from '../api';
import { useI18n, type UiLang } from '../i18n';
import type {
  ProtocolAskChunkKind,
  ProtocolAskCitation,
  ProtocolAskResponse,
} from '../types';

export interface AskProtocolBoxProps {
  token: string;
  recordingId?: string;
  providerFilter?: string;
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
    return `[${citation.timestamp}]`;
  }
  const entry = CHUNK_KIND_LABELS[citation.chunk_kind];
  return entry ? entry[lang] : citation.chunk_kind;
}

function formatShortDate(iso: string | null, lang: UiLang): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString(lang === 'en' ? 'en-US' : 'de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

export function AskProtocolBox({
  token,
  recordingId,
  providerFilter,
  onSelectCitation,
}: AskProtocolBoxProps) {
  const { lang, tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProtocolAskResponse | null>(null);

  const requestSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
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

  if (!expanded) {
    return (
      <div className="flex items-center" data-testid="ask-ai-toggle-btn">
        <Button
          variant="ghost"
          size="sm"
          icon={<Sparkles className="h-3.5 w-3.5" />}
          label={toggleLabel}
          onClick={() => setExpanded(true)}
        />
      </div>
    );
  }

  return (
    <div
      className="rounded-xl border border-[var(--color-border)] bg-[var(--color-background-subtle,var(--color-background-muted))] p-3.5"
      data-testid="ask-ai-panel"
    >
      <VStack gap={3}>
        <HStack justify="between" vAlign="center" gap={2}>
          <HStack gap={2} vAlign="center">
            <Sparkles className="h-4 w-4 shrink-0 wl-text-accent" />
            <Text type="body" weight="semibold">
              {recordingId
                ? tr('Frage an dieses Protokoll', 'Ask this protocol')
                : tr('Frage an das Protokoll-Archiv', 'Ask protocol archive')}
            </Text>
          </HStack>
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

        <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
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
          <div data-testid="ask-ai-submit-btn">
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
            className="rounded-lg border border-[var(--color-border)] bg-[var(--color-background-default)] p-3"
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
                    className="m-0 text-[14px] leading-relaxed text-[var(--color-text-primary)] whitespace-pre-wrap wl-break-anywhere"
                  >
                    {result.answer}
                  </p>
                  {result.citations.length > 0 && (
                    <VStack gap={1.5}>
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
                            className="w-full text-left rounded-md border border-[var(--color-border)] px-2.5 py-2 hover:bg-[var(--color-background-muted)] transition-colors cursor-pointer"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="wl-citation-chip">
                                {citationChipLabel(citation, lang)}
                              </span>
                              {!recordingId && (
                                <span className="text-[12px] font-semibold text-[var(--color-text-primary)]">
                                  {citation.recording_title}
                                </span>
                              )}
                              {!recordingId && dateLabel && (
                                <span className="text-[11px] text-[var(--color-text-secondary)]">
                                  · {dateLabel}
                                </span>
                              )}
                              {citation.speaker_label && (
                                <span className="text-[12px] font-medium text-[var(--color-text-secondary)]">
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
                    </VStack>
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
