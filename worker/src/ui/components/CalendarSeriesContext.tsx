import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, History, Repeat, X } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { fetchCalendarEventPreviousContext } from '../api';
import { translateStatic, type UiLang, useI18n } from '../i18n';
import type { CalendarSyncedEventInfo, PreviousSeriesContext } from '../types';

export function isPastCalendarSlot(
  endsAt: string | null | undefined,
  nowMs: number
): boolean {
  return endsAt != null && new Date(endsAt).getTime() < nowMs;
}

export function formatCalendarSkipReasonLabel(
  ev: CalendarSyncedEventInfo,
  lang: UiLang
): string | null {
  if (ev.auto_record || !ev.skip_reason) return null;
  if (ev.skip_reason === 'private') {
    return translateStatic('Privat', 'Private', undefined, lang);
  }
  if (ev.skip_reason === 'one_on_one') return '1:1';
  if (ev.skip_reason === 'series_muted') {
    return translateStatic('Serie aus', 'Series off', undefined, lang);
  }
  return null;
}

const PREVIOUS_CONTEXT_CACHE_TTL_MS = 60_000;

export function usePreviousSeriesContext(token: string) {
  const [openEvent, setOpenEvent] = useState<CalendarSyncedEventInfo | null>(
    null
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [context, setContext] = useState<PreviousSeriesContext | null>(null);
  const cacheRef = useRef<
    Map<string, { value: PreviousSeriesContext; fetchedAt: number }>
  >(new Map());
  const reqSeqRef = useRef(0);
  const prevTokenRef = useRef(token);

  useEffect(() => {
    if (prevTokenRef.current === token) return;
    prevTokenRef.current = token;
    reqSeqRef.current += 1;
    cacheRef.current.clear();
    setOpenEvent(null);
    setLoading(false);
    setError(null);
    setContext(null);
  }, [token]);

  const close = useCallback(() => {
    reqSeqRef.current += 1;
    setOpenEvent(null);
    setLoading(false);
    setError(null);
    setContext(null);
  }, []);

  const resetCache = useCallback(() => {
    reqSeqRef.current += 1;
    cacheRef.current.clear();
    setOpenEvent(null);
    setLoading(false);
    setError(null);
    setContext(null);
  }, []);

  const toggleEvent = useCallback(
    async (ev: CalendarSyncedEventInfo) => {
      if (!token) return;
      if (openEvent?.id === ev.id) {
        close();
        return;
      }
      setOpenEvent(ev);
      setError(null);
      const cached = cacheRef.current.get(ev.id);
      if (
        cached &&
        Date.now() - cached.fetchedAt < PREVIOUS_CONTEXT_CACHE_TTL_MS
      ) {
        reqSeqRef.current += 1;
        setContext(cached.value);
        setLoading(false);
        return;
      }
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setContext(cached?.value ?? null);
      try {
        const res = await fetchCalendarEventPreviousContext(token, ev.id);
        if (seq !== reqSeqRef.current) return;
        if (res.previous) {
          cacheRef.current.set(ev.id, {
            value: res.previous,
            fetchedAt: Date.now(),
          });
        } else {
          cacheRef.current.delete(ev.id);
        }
        setContext(res.previous);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [close, openEvent?.id, token]
  );

  return { openEvent, loading, error, context, toggleEvent, close, resetCache };
}

export interface PreviousSeriesContextCardProps {
  event: CalendarSyncedEventInfo;
  loading: boolean;
  error: string | null;
  context: PreviousSeriesContext | null;
  onClose: () => void;
  onSelectRecording: (recordingId: string) => void;
}

export function PreviousSeriesContextCard({
  event,
  loading,
  error,
  context,
  onClose,
  onSelectRecording,
}: PreviousSeriesContextCardProps) {
  const { localeTag, tr } = useI18n();
  const cardRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (event.id) {
      cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [event.id, onClose]);

  const formattedPrevDate = context
    ? new Date(context.starts_at).toLocaleString(localeTag, {
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : null;

  const hasStructuredContent = Boolean(
    context &&
      (context.summary ||
        context.decisions.length > 0 ||
        context.action_items.length > 0)
  );

  return (
    <section
      ref={cardRef}
      data-testid="previous-series-context-card"
      aria-label={tr('Letzte Sitzung der Serie', 'Last session in series')}
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-background-surface)] p-3.5"
    >
      <VStack gap={2}>
        <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <History className="h-4 w-4 shrink-0 text-[var(--color-text-secondary)]" />
            <Text type="supporting" weight="semibold" color="primary">
              {tr('Letzte Sitzung', 'Last session')} ·{' '}
              {context?.title ||
                event.title ||
                tr('Terminserie', 'Recurring series')}
            </Text>
            {formattedPrevDate && (
              <Token size="sm" color="gray" label={formattedPrevDate} />
            )}
          </HStack>
          <HStack gap={1.5} vAlign="center">
            {context && (
              <div data-testid="previous-series-open-btn">
                <Button
                  variant="secondary"
                  size="sm"
                  label={tr('Protokoll öffnen', 'Open protocol')}
                  endContent={<ArrowRight className="h-3.5 w-3.5" />}
                  onClick={() =>
                    onSelectRecording(context.previous_recording_id)
                  }
                />
              </div>
            )}
            <IconButton
              variant="ghost"
              size="sm"
              label={tr('Schließen', 'Close')}
              icon={<X className="h-3.5 w-3.5" />}
              onClick={onClose}
            />
          </HStack>
        </HStack>

        {loading ? (
          <Text type="supporting" color="secondary">
            {tr('Lade letzte Sitzung…', 'Loading last session…')}
          </Text>
        ) : error ? (
          <Text type="supporting" color="secondary">
            {error}
          </Text>
        ) : !context ? (
          <Text type="supporting" color="secondary">
            {tr(
              'Noch kein abgeschlossenes Protokoll in dieser Terminserie vorhanden.',
              'No completed previous protocol in this series yet.'
            )}
          </Text>
        ) : !hasStructuredContent ? (
          <Text type="supporting" color="secondary">
            {tr(
              'Abgeschlossenes Protokoll ohne KI-Zusammenfassung — über „Protokoll öffnen“ einsehbar.',
              'Completed protocol without AI summary — open protocol to review.'
            )}
          </Text>
        ) : (
          <VStack gap={2}>
            {context.summary && (
              <Text type="supporting" color="primary">
                {context.summary}
              </Text>
            )}
            {context.decisions.length > 0 && (
              <VStack gap={1}>
                <Text type="supporting" weight="semibold" color="primary">
                  {tr('Entscheidungen', 'Decisions')}
                </Text>
                <ul className="list-disc ps-5 space-y-1 text-[13px] text-[var(--color-text-secondary)]">
                  {context.decisions.map((d, idx) => (
                    <li key={`${d.text}-${idx}`}>{d.text}</li>
                  ))}
                </ul>
              </VStack>
            )}
            {context.action_items.length > 0 && (
              <VStack gap={1}>
                <Text type="supporting" weight="semibold" color="primary">
                  {tr('Aufgaben', 'Action items')}
                </Text>
                <ul className="list-disc ps-5 space-y-1 text-[13px] text-[var(--color-text-secondary)]">
                  {context.action_items.map((item, idx) => (
                    <li key={`${item.owner}-${item.task}-${idx}`}>
                      {item.owner && (
                        <strong className="font-semibold text-[var(--color-text-primary)]">
                          {item.owner}:{' '}
                        </strong>
                      )}
                      <span>{item.task}</span>
                      {item.due && (
                        <span className="ms-1.5 text-[12px] text-[var(--color-text-secondary)]">
                          ({item.due})
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </VStack>
            )}
          </VStack>
        )}
      </VStack>
    </section>
  );
}

export interface SeriesToggleScopePromptProps {
  sectionRef?: React.RefObject<HTMLElement | null>;
  testId: string;
  event: CalendarSyncedEventInfo;
  enabled: boolean;
  isBusy: boolean;
  onChooseScope: (scope: 'event' | 'series') => void;
  onCancel: () => void;
}

export function SeriesToggleScopePrompt({
  sectionRef,
  testId,
  event,
  enabled,
  isBusy,
  onChooseScope,
  onCancel,
}: SeriesToggleScopePromptProps) {
  const { tr } = useI18n();

  return (
    <section
      ref={sectionRef}
      data-testid={testId}
      aria-label={tr('Serienauswahl', 'Series scope selection')}
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-background-surface)] px-3.5 py-2.5"
    >
      <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
        <HStack gap={2} vAlign="center">
          <Repeat className="h-4 w-4 shrink-0 text-[var(--color-text-secondary)]" />
          <Text type="supporting" color="primary">
            <strong className="font-semibold">
              {event.title || tr('Terminserie', 'Recurring series')}
            </strong>{' '}
            —{' '}
            {enabled
              ? tr('Aufnahme aktivieren für:', 'Enable recording for:')
              : tr('Aufnahme deaktivieren für:', 'Disable recording for:')}
          </Text>
        </HStack>
        <HStack gap={1.5} wrap="wrap" vAlign="center">
          <div data-testid="series-toggle-event-btn">
            <Button
              variant="secondary"
              size="sm"
              isDisabled={isBusy}
              label={tr('Nur diesen Termin', 'Only this event')}
              onClick={() => onChooseScope('event')}
            />
          </div>
          <div data-testid="series-toggle-series-btn">
            <Button
              variant="primary"
              size="sm"
              isDisabled={isBusy}
              label={tr('Diese & künftige (Serie)', 'This & future in series')}
              onClick={() => onChooseScope('series')}
            />
          </div>
          <Button
            variant="ghost"
            size="sm"
            label={tr('Abbrechen', 'Cancel')}
            onClick={onCancel}
          />
        </HStack>
      </HStack>
    </section>
  );
}
