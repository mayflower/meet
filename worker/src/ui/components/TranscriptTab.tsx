import React, {
  Suspense,
  lazy,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  BookOpen,
  Check,
  Copy,
  Edit3,
  FileText,
  MicOff,
  Pause,
  Play,
  Plus,
  Replace,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { TextInput } from '@astryxdesign/core/TextInput';
import { IconButton } from '@astryxdesign/core/IconButton';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Button } from '@astryxdesign/core/Button';
import { Banner } from '@astryxdesign/core/Banner';
import {
  ATTRIBUTION_STATUS_LABELS,
  formatWallClockTime,
  generateRecordingSummary,
  getInstanceInfo,
  getSourceFilterKey,
  matchesKeyframeSourceFilter,
  matchesSourceFilter,
  updateRecordingProtocol,
  upsertGlossaryEntries,
} from '../api';
import {
  formatPercent,
  getKeyframeStrings,
  localizeAttributionStatus,
  useI18n,
} from '../i18n';
import { useAudioSnippetPlayer } from '../hooks/useAudioSnippetPlayer';
import { useKeyframeBlobs } from '../hooks/useKeyframeBlobs';
import { useProtocolNotes } from '../hooks/useProtocolNotes';
import { extractGlossarySuggestions } from '../glossaryLearning';
import type {
  OptedOutWindow,
  ParticipationState,
  PauseWindow,
  ProcessingState,
  ProtocolAskCitation,
  ProtocolSummary,
  RecordingKeyframe,
  SourceSummary,
  SummaryTemplateItem,
  TranscriptSegment,
} from '../types';
import { AskProtocolBox } from './AskProtocolBox';
import { KeyframeTimelineCard } from './KeyframeTimelineCard';
import { ProtocolNotesSection } from './ProtocolNotesSection';
import {
  type ActionItemDraftRow,
  type DecisionDraftRow,
  ProtocolSummarySection,
  type TopicDraftRow,
} from './ProtocolSummarySection';
import { LiveWaveform } from './ui/primitives';

const KeyframePreviewModal = lazy(() =>
  import('./KeyframePreviewModal').then((m) => ({
    default: m.KeyframePreviewModal,
  }))
);

function turnInitials(name: string): string {
  const cleaned = name.replace(/\(.*?\)/g, '').trim();
  const parts = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (parts.length === 0) return 'T';
  if (parts.length === 1) return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
  const first = Array.from(parts[0])[0] || '';
  const last = Array.from(parts[parts.length - 1])[0] || '';
  return (first + last).toUpperCase();
}

function foldSearchText(raw: string): string {
  // Preserve U+200C (ZWNJ) while normalizing Arabic/Persian Yeh & Kaf variants
  return raw
    .replace(/\u064a/g, '\u06cc')
    .replace(/\u0643/g, '\u06a9')
    .toLowerCase();
}

interface CompiledSearchHighlight {
  regex: RegExp;
  foldedQuery: string;
}

function compileSearchHighlight(query: string): CompiledSearchHighlight | null {
  const q = query.trim();
  if (!q) return null;
  const escaped = q
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[\u064a\u06cc]/g, '[\u064a\u06cc]')
    .replace(/[\u0643\u06a9]/g, '[\u0643\u06a9]');
  return {
    regex: new RegExp(`(${escaped})`, 'gi'),
    foldedQuery: foldSearchText(q),
  };
}

function renderHighlightedText(
  text: string,
  compiled: CompiledSearchHighlight | null
): React.ReactNode {
  if (!compiled) return text;
  const parts = text.split(compiled.regex);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    foldSearchText(part) === compiled.foldedQuery ? (
      <mark key={idx} className="wl-search-hit">
        {part}
      </mark>
    ) : (
      part
    )
  );
}

export interface TranscriptTabProps {
  recordingId: string;
  token?: string;
  isOperator?: boolean;
  participation: ParticipationState;
  processing: ProcessingState;
  isPaused?: boolean;
  timeOriginUtc?: string | null;
  audioAvailable?: boolean;
  summary?: ProtocolSummary | null;
  pinnedTemplateId?: string | null;
  summaryTemplates?: SummaryTemplateItem[];
  notes?: string;
  blendNotesInSummary?: boolean;
  termReplacements?: Record<string, string>;
  segments: TranscriptSegment[];
  keyframes?: RecordingKeyframe[];
  focusKeyframeId?: string | null;
  focusTimestampSeconds?: number | null;
  focusSection?: 'summary' | 'notes' | null;
  pauseWindows?: PauseWindow[];
  optedOutWindows?: OptedOutWindow[];
  sources: SourceSummary[];
  selectedSourceFilter: string;
  onSelectedSourceFilterChange: (sourceId: string) => void;
  onProtocolUpdated?: () => void;
  onOpenGlossary?: () => void;
  onGlossaryUpdated?: () => void;
}

interface TurnParagraph {
  id: string;
  start: number;
  end: number;
  text: string;
}

interface GroupedTurn {
  id: string;
  streamId: string;
  speakerKey: string;
  speakerLabel: string;
  speakerName: string | null;
  providerSourceId: string;
  filterKey: string;
  attributionStatus: string;
  start: number;
  end: number;
  paragraphs: TurnParagraph[];
}

type TimelineItem =
  | { kind: 'turn'; offset: number; turn: GroupedTurn }
  | { kind: 'keyframe'; offset: number; keyframe: RecordingKeyframe }
  | { kind: 'pause'; offset: number; pause: PauseWindow; index: number }
  | { kind: 'opted_out'; offset: number; window: OptedOutWindow; index: number };

export function TranscriptTab({
  recordingId,
  token = '',
  isOperator = false,
  participation,
  processing,
  isPaused = false,
  timeOriginUtc,
  audioAvailable = false,
  summary,
  pinnedTemplateId = null,
  summaryTemplates = [],
  notes = '',
  blendNotesInSummary = true,
  termReplacements = {},
  segments,
  keyframes = [],
  focusKeyframeId = null,
  focusTimestampSeconds = null,
  focusSection = null,
  pauseWindows = [],
  optedOutWindows = [],
  sources,
  selectedSourceFilter,
  onSelectedSourceFilterChange,
  onProtocolUpdated,
  onOpenGlossary,
  onGlossaryUpdated,
}: TranscriptTabProps) {
  const { lang, tr } = useI18n();
  const kStr = getKeyframeStrings(lang);
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const compiledSearchHighlight = useMemo(
    () => compileSearchHighlight(deferredSearchQuery),
    [deferredSearchQuery]
  );
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [citedElementId, setCitedElementId] = useState<string | null>(null);
  const [citationNotice, setCitationNotice] = useState('');
  const citeTimerRef = useRef<number | null>(null);

  // AI Summary, Decisions & manual To-Do editor state
  const [generatingSummary, setGeneratingSummary] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    () => summary?.template_id || pinnedTemplateId || '__auto__'
  );
  const templateUserPickedRef = useRef(false);
  const effectiveSelectedTemplateId =
    selectedTemplateId === '__auto__'
      ? '__auto__'
      : summaryTemplates.length > 0 &&
          !summaryTemplates.some((tpl) => tpl.id === selectedTemplateId)
        ? '__auto__'
        : selectedTemplateId;
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState('');
  const [decisionsDraft, setDecisionsDraft] = useState<DecisionDraftRow[]>([]);
  const [topicsDraft, setTopicsDraft] = useState<TopicDraftRow[]>([]);
  const [actionItemsDraft, setActionItemsDraft] = useState<
    ActionItemDraftRow[]
  >([]);
  const [savingSummary, setSavingSummary] = useState(false);

  const {
    notesSectionRef,
    notesFocusedRef,
    notesDraftRef,
    lastSavedNotesRef,
    notesDraft,
    notesExpanded,
    setNotesExpanded,
    blendNotes,
    savingBlendToggle,
    notesSaveState,
    notesDirtySinceSummary,
    saveNotesNow,
    flushPendingNotes,
    handleNotesChange,
    handleToggleBlendNotes,
    markCleanAfterSummary,
    focusNotesSection,
  } = useProtocolNotes({
    recordingId,
    token,
    isOperator,
    notes,
    blendNotesInSummary,
    onProtocolUpdated,
    onError: setSummaryError,
  });

  const { playingTurnId, loadingAudioTurnId, handlePlaySnippet } =
    useAudioSnippetPlayer({
      recordingId,
      token,
      onError: setSummaryError,
    });

  // Inline turn & speaker edit state
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editSpeakerName, setEditSpeakerName] = useState('');
  const [editTurnText, setEditTurnText] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [confirmDiscardTurnEdit, setConfirmDiscardTurnEdit] = useState(false);

  // Speaker chips overflow & keyboard turn navigation
  const [showAllSpeakers, setShowAllSpeakers] = useState(false);
  const [kbActiveTurnId, setKbActiveTurnId] = useState<string | null>(null);

  // Term replacement bar state
  const [showTermBar, setShowTermBar] = useState(false);
  const [termFrom, setTermFrom] = useState('');
  const [termTo, setTermTo] = useState('');
  const [saveTermGlobally, setSaveTermGlobally] = useState(true);
  const [termSavedNotice, setTermSavedNotice] = useState<string | null>(null);
  const [savingTerm, setSavingTerm] = useState(false);
  const savingTermRef = useRef(false);
  const [removedTermUndo, setRemovedTermUndo] = useState<{
    from: string;
    to: string;
  } | null>(null);
  const removedTermUndoTimerRef = useRef<number | null>(null);
  const [learnedSuggestions, setLearnedSuggestions] = useState<
    Array<{ from: string; to: string; status: 'pending' | 'saving' | 'saved' }>
  >([]);
  const [learnedAnchorTurnId, setLearnedAnchorTurnId] = useState<string | null>(
    null
  );

  const {
    keyframeBlobUrls,
    keyframeErrors,
    previewKeyframe,
    setPreviewKeyframe,
    confirmDeleteKeyframe,
    setConfirmDeleteKeyframe,
    deletingKeyframeId,
    requestKeyframeImage,
    handleConfirmDeleteKeyframe,
  } = useKeyframeBlobs({
    recordingId,
    token,
    onProtocolUpdated,
    onError: setSummaryError,
  });

  const latestResetPropsRef = useRef({
    summaryTemplateId: summary?.template_id,
    pinnedTemplateId,
  });
  latestResetPropsRef.current = {
    summaryTemplateId: summary?.template_id,
    pinnedTemplateId,
  };

  useEffect(() => {
    if (!recordingId) return;
    const initial = latestResetPropsRef.current;
    setEditingSummary(false);
    setSummaryError(null);
    setTermSavedNotice(null);
    setLearnedSuggestions([]);
    setLearnedAnchorTurnId(null);
    setEditingTurnId(null);
    setCitedElementId(null);
    templateUserPickedRef.current = false;
    setSelectedTemplateId(
      initial.summaryTemplateId || initial.pinnedTemplateId || '__auto__'
    );
  }, [recordingId]);

  useEffect(() => {
    if (!templateUserPickedRef.current) {
      setSelectedTemplateId(
        summary?.template_id || pinnedTemplateId || '__auto__'
      );
    }
  }, [summary?.template_id, pinnedTemplateId]);

  useEffect(() => {
    return () => {
      if (citeTimerRef.current !== null) {
        window.clearTimeout(citeTimerRef.current);
        citeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!focusKeyframeId || keyframes.length === 0) return;
    const target = keyframes.find((k) => k.id === focusKeyframeId);
    if (!target) return;
    requestKeyframeImage(target);
    const frame = window.requestAnimationFrame(() => {
      const el = document.getElementById(`keyframe-${focusKeyframeId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusKeyframeId, keyframes, requestKeyframeImage]);

  const jumpToProtocolOffset = useCallback(
    (offsetSec?: number, rawTimestamp?: string) => {
      let targetSec: number | null =
        typeof offsetSec === 'number' && Number.isFinite(offsetSec)
          ? Math.max(0, offsetSec)
          : null;

      const cleanTs = (rawTimestamp || '').replace(/^\[|\]$/g, '').trim();
      if (targetSec === null && cleanTs) {
        for (const seg of segments) {
          const wall = formatWallClockTime(seg.start, timeOriginUtc);
          if (wall === cleanTs || wall.startsWith(cleanTs)) {
            targetSec = seg.start;
            break;
          }
        }
        if (targetSec === null) {
          for (const kf of keyframes) {
            const wall = formatWallClockTime(kf.offset_seconds, timeOriginUtc);
            if (wall === cleanTs || wall.startsWith(cleanTs)) {
              targetSec = kf.offset_seconds;
              break;
            }
          }
        }
        if (targetSec === null) {
          const parts = cleanTs.split(':').map((p) => Number(p));
          if (
            parts.every((n) => Number.isFinite(n) && n >= 0) &&
            parts.length >= 2 &&
            parts.length <= 3
          ) {
            targetSec =
              parts.length === 3
                ? parts[0] * 3600 + parts[1] * 60 + parts[2]
                : parts[0] * 60 + parts[1];
          }
        }
      }

      if (targetSec === null) return;

      for (const kf of keyframes) {
        if (Math.abs(kf.offset_seconds - targetSec) <= 20) {
          requestKeyframeImage(kf);
        }
      }

      // Resolve first segment ID of the turn covering or closest to targetSec
      const allTurnAnchors: Array<{
        domId: string;
        start: number;
        end: number;
      }> = [];
      for (const seg of segments) {
        const segId =
          seg.segment_id || seg.id || `${seg.stream_id}-${seg.start}`;
        const prev = allTurnAnchors[allTurnAnchors.length - 1];
        if (prev && prev.domId === `seg-${segId}`) {
          prev.end = Math.max(prev.end, seg.end);
        } else {
          allTurnAnchors.push({
            domId: `seg-${segId}`,
            start: seg.start,
            end: seg.end,
          });
        }
      }

      let bestDomId: string | null = null;
      const overlappingTurns = allTurnAnchors.filter(
        (t) => targetSec! >= t.start - 2.5 && targetSec! <= t.end + 2.5
      );
      if (overlappingTurns.length > 0) {
        overlappingTurns.sort(
          (a, b) =>
            Math.abs(a.start - targetSec!) - Math.abs(b.start - targetSec!)
        );
        bestDomId = overlappingTurns[0].domId;
      } else {
        const candidates: Array<{ domId: string; dist: number }> = [
          ...allTurnAnchors.map((t) => ({
            domId: t.domId,
            dist: Math.min(
              Math.abs(t.start - targetSec!),
              Math.abs(t.end - targetSec!)
            ),
          })),
          ...keyframes.map((kf) => ({
            domId: `keyframe-${kf.id}`,
            dist: Math.abs(kf.offset_seconds - targetSec!),
          })),
        ];
        if (candidates.length > 0) {
          candidates.sort((a, b) => a.dist - b.dist);
          bestDomId = candidates[0].domId;
        }
      }

      if (!bestDomId) return;

      if (searchQuery || selectedSourceFilter) {
        setSearchQuery('');
        onSelectedSourceFilterChange('');
      }

      const scrollAndHighlight = (attempt = 0) => {
        const el = document.getElementById(bestDomId!);
        if (!el) {
          if (attempt < 3) {
            window.requestAnimationFrame(() => scrollAndHighlight(attempt + 1));
          }
          return;
        }
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.focus({ preventScroll: true });
        setCitedElementId(bestDomId);
        setCitationNotice(
          tr(
            'Zur zitierten Stelle im Protokoll gesprungen.',
            'Jumped to cited statement in transcript.'
          )
        );
        if (citeTimerRef.current !== null) {
          window.clearTimeout(citeTimerRef.current);
        }
        citeTimerRef.current = window.setTimeout(() => {
          setCitedElementId((cur) => (cur === bestDomId ? null : cur));
          setCitationNotice('');
          citeTimerRef.current = null;
        }, 2600);
      };

      window.requestAnimationFrame(() => scrollAndHighlight(0));
    },
    [
      segments,
      keyframes,
      timeOriginUtc,
      searchQuery,
      selectedSourceFilter,
      onSelectedSourceFilterChange,
      requestKeyframeImage,
      tr,
    ]
  );

  const lastFocusedTsRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      focusTimestampSeconds == null ||
      (segments.length === 0 && keyframes.length === 0)
    ) {
      return;
    }
    const key = `${recordingId}:${focusTimestampSeconds}`;
    if (lastFocusedTsRef.current === key) return;
    lastFocusedTsRef.current = key;
    jumpToProtocolOffset(focusTimestampSeconds);
  }, [
    recordingId,
    focusTimestampSeconds,
    segments.length,
    keyframes.length,
    jumpToProtocolOffset,
  ]);

  useEffect(() => {
    if (!focusSection || !recordingId) return;
    if (focusSection === 'notes') {
      focusNotesSection();
    } else if (focusSection === 'summary') {
      window.requestAnimationFrame(() => {
        document
          .getElementById('protocol-summary')
          ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }, [recordingId, focusSection, focusNotesSection]);

  const handleSelectAskCitation = useCallback(
    (citation: ProtocolAskCitation) => {
      if (citation.keyframe_id) {
        const kf = keyframes.find((item) => item.id === citation.keyframe_id);
        if (kf) {
          if (searchQuery) setSearchQuery('');
          if (selectedSourceFilter) onSelectedSourceFilterChange('');
          void requestKeyframeImage(kf);
          const domId = `keyframe-${kf.id}`;
          const scrollToKeyframe = (attempt: number) => {
            const el = document.getElementById(domId);
            if (!el) {
              if (attempt < 6) {
                window.requestAnimationFrame(() =>
                  scrollToKeyframe(attempt + 1)
                );
              }
              return;
            }
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.focus({ preventScroll: true });
            setCitedElementId(domId);
            setCitationNotice(
              tr(
                'Zur zitierten Folie im Protokoll gesprungen.',
                'Jumped to cited slide in transcript.'
              )
            );
            if (citeTimerRef.current) {
              window.clearTimeout(citeTimerRef.current);
            }
            citeTimerRef.current = window.setTimeout(() => {
              setCitedElementId((cur) => (cur === domId ? null : cur));
              setCitationNotice('');
              citeTimerRef.current = null;
            }, 2600);
          };
          window.requestAnimationFrame(() => scrollToKeyframe(0));
          return;
        }
      }
      if (citation.offset_seconds != null || citation.timestamp != null) {
        jumpToProtocolOffset(
          citation.offset_seconds ?? undefined,
          citation.timestamp ?? undefined
        );
        return;
      }
      if (citation.chunk_kind === 'notes') {
        focusNotesSection();
        return;
      }
      document
        .getElementById('protocol-summary')
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    [
      keyframes,
      searchQuery,
      selectedSourceFilter,
      onSelectedSourceFilterChange,
      requestKeyframeImage,
      jumpToProtocolOffset,
      focusNotesSection,
      tr,
    ]
  );

  const allSpeakersLabel = tr('Alle ({count})', 'All ({count})', {
    count: sources.length,
  });

  const filteredKeyframes = useMemo(() => {
    const q = foldSearchText(deferredSearchQuery.trim());
    return keyframes.filter((kf) => {
      if (
        selectedSourceFilter &&
        !matchesKeyframeSourceFilter(kf, selectedSourceFilter)
      ) {
        return false;
      }
      if (!q) return true;
      const hay = foldSearchText(
        `${kf.presenter} ${kf.provider_source_id} bildschirmfreigabe screen share folie slide`
      );
      return hay.includes(q);
    });
  }, [keyframes, selectedSourceFilter, deferredSearchQuery]);

  const filteredSegments = useMemo(() => {
    const q = foldSearchText(deferredSearchQuery.trim());
    return segments.filter((seg) => {
      if (
        selectedSourceFilter &&
        !matchesSourceFilter(seg, selectedSourceFilter)
      ) {
        return false;
      }
      if (!q) return true;
      const hay = foldSearchText(
        `${seg.speaker_label} ${seg.participant_name || seg.speaker_name || ''} ${seg.text}`
      );
      return hay.includes(q);
    });
  }, [segments, selectedSourceFilter, deferredSearchQuery]);

  const groupedTurns = useMemo<GroupedTurn[]>(() => {
    const turns: GroupedTurn[] = [];
    for (const seg of filteredSegments) {
      const segId = seg.segment_id || seg.id || `${seg.stream_id}-${seg.start}`;
      const segPid = seg.participant_id || seg.speaker_id;
      const segName = seg.participant_name || seg.speaker_name;
      const speakerKey = segPid || seg.speaker_label || seg.provider_source_id;
      const segFilterKey = segPid
        ? `participant:${segPid}`
        : segName
          ? `name:${segName}`
          : seg.provider_source_id;
      const segAttrStatus =
        seg.attribution_status ||
        (seg.attribution_unknown
          ? 'unknown'
          : segPid
            ? 'bound'
            : 'unbound');
      const prev = turns[turns.length - 1];
      if (prev && prev.id === segId) {
        prev.end = Math.max(prev.end, seg.end);
        const lastPara = prev.paragraphs[prev.paragraphs.length - 1];
        if (lastPara) {
          lastPara.end = Math.max(lastPara.end, seg.end);
          lastPara.text = `${lastPara.text} ${seg.text}`;
        }
      } else {
        turns.push({
          id: segId,
          streamId: seg.stream_id,
          speakerKey,
          speakerLabel: seg.speaker_label,
          speakerName: segName,
          providerSourceId: seg.provider_source_id,
          filterKey: segFilterKey,
          attributionStatus: segAttrStatus,
          start: seg.start,
          end: seg.end,
          paragraphs: [
            {
              id: segId,
              start: seg.start,
              end: seg.end,
              text: seg.text,
            },
          ],
        });
      }
    }
    return turns;
  }, [filteredSegments]);

  const filteredPauseWindows = useMemo(() => {
    if (selectedSourceFilter && selectedSourceFilter !== 'all') return [];
    const q = deferredSearchQuery.trim().toLowerCase();
    if (!q) return pauseWindows;
    return pauseWindows.filter((pw) => {
      const hay =
        `${pw.by || ''} pause off the record off-the-record pausiert`.toLowerCase();
      return hay.includes(q);
    });
  }, [pauseWindows, selectedSourceFilter, deferredSearchQuery]);

  const filteredOptedOutWindows = useMemo(() => {
    if (selectedSourceFilter && selectedSourceFilter !== 'all') return [];
    const q = deferredSearchQuery.trim().toLowerCase();
    if (!q) return optedOutWindows;
    const hay = 'opt out opt-out opted out comment ausgenommen beitrag';
    return hay.includes(q) ? optedOutWindows : [];
  }, [optedOutWindows, selectedSourceFilter, deferredSearchQuery]);

  const timelineItems = useMemo<TimelineItem[]>(() => {
    const items: TimelineItem[] = [
      ...groupedTurns.map(
        (turn): TimelineItem => ({ kind: 'turn', offset: turn.start, turn })
      ),
      ...filteredKeyframes.map(
        (kf): TimelineItem => ({
          kind: 'keyframe',
          offset: kf.offset_seconds,
          keyframe: kf,
        })
      ),
      ...filteredPauseWindows.map(
        (pause, index): TimelineItem => ({
          kind: 'pause',
          offset: pause.offset_seconds,
          pause,
          index,
        })
      ),
      ...filteredOptedOutWindows.map(
        (window, index): TimelineItem => ({
          kind: 'opted_out',
          offset: window.offset_seconds,
          window,
          index,
        })
      ),
    ];
    const kindRank: Record<TimelineItem['kind'], number> = {
      pause: 0,
      keyframe: 1,
      opted_out: 2,
      turn: 3,
    };
    items.sort((a, b) => {
      if (a.offset !== b.offset) return a.offset - b.offset;
      return kindRank[a.kind] - kindRank[b.kind];
    });
    return items;
  }, [
    groupedTurns,
    filteredKeyframes,
    filteredPauseWindows,
    filteredOptedOutWindows,
  ]);

  const handleCopyTurn = async (turn: GroupedTurn) => {
    if (!navigator.clipboard) return;
    const text = `[${formatWallClockTime(turn.start, timeOriginUtc)}] ${turn.speakerLabel}: ${turn.paragraphs.map((p) => p.text).join('\n')}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTurnId(turn.id);
      setTimeout(() => setCopiedTurnId(null), 1600);
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleGenerateSummary = async () => {
    if (!token || generatingSummary) return;
    setSummaryError(null);
    setGeneratingSummary(true);
    try {
      const saved = await flushPendingNotes();
      if (!saved) return;
      await generateRecordingSummary(
        token,
        recordingId,
        effectiveSelectedTemplateId === '__auto__'
          ? undefined
          : effectiveSelectedTemplateId
      );
      setEditingSummary(false);
      markCleanAfterSummary();
      onProtocolUpdated?.();
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    } finally {
      setGeneratingSummary(false);
    }
  };

  const handleStartEditSummary = () => {
    setSummaryError(null);
    setSummaryDraft(summary?.summary || '');
    setDecisionsDraft(
      (summary?.decisions || []).map((d) => ({
        text: d.text || '',
        timestamp: d.timestamp || '',
        offset_seconds: d.offset_seconds,
      }))
    );
    setTopicsDraft(
      (summary?.topics || []).map((t) => ({
        title: t.title || '',
        details: t.details || '',
        timestamp: t.timestamp || '',
        offset_seconds: t.offset_seconds,
      }))
    );
    const existingItems = (summary?.action_items || []).map((item) => ({
      owner: item.owner || 'Team',
      task: item.task || '',
      due: item.due || '',
      timestamp: item.timestamp || '',
      offset_seconds: item.offset_seconds,
    }));
    setActionItemsDraft(
      existingItems.length > 0
        ? existingItems
        : [{ owner: 'Team', task: '', due: '', timestamp: '' }]
    );
    setEditingSummary(true);
  };

  const handleSaveSummaryDraft = async () => {
    if (!token || savingSummary) return;
    setSummaryError(null);
    setSavingSummary(true);
    try {
      const cleanedDecisions = decisionsDraft
        .map((d) => {
          const ts = d.timestamp.replace(/\s+/g, ' ').trim();
          return {
            text: d.text.replace(/\s+/g, ' ').trim(),
            ...(ts ? { timestamp: ts } : {}),
            ...(ts && d.offset_seconds != null
              ? { offset_seconds: d.offset_seconds }
              : {}),
          };
        })
        .filter((d) => d.text.length > 0);
      const cleanedTopics = topicsDraft
        .map((t) => {
          const ts = t.timestamp.replace(/\s+/g, ' ').trim();
          return {
            title: t.title.replace(/\s+/g, ' ').trim(),
            details: t.details.replace(/\s+/g, ' ').trim(),
            ...(ts ? { timestamp: ts } : {}),
            ...(ts && t.offset_seconds != null
              ? { offset_seconds: t.offset_seconds }
              : {}),
          };
        })
        .filter((t) => t.title.length > 0 || t.details.length > 0);
      const cleanedActions = actionItemsDraft
        .filter((a) => a.task.trim().length > 0)
        .map((a) => {
          const ts = a.timestamp.replace(/\s+/g, ' ').trim();
          return {
            owner: a.owner.replace(/\s+/g, ' ').trim() || 'Team',
            task: a.task.replace(/\s+/g, ' ').trim(),
            ...(a.due.replace(/\s+/g, ' ').trim()
              ? { due: a.due.replace(/\s+/g, ' ').trim() }
              : {}),
            ...(ts ? { timestamp: ts } : {}),
            ...(ts && a.offset_seconds != null
              ? { offset_seconds: a.offset_seconds }
              : {}),
          };
        });
      await updateRecordingProtocol(token, recordingId, {
        summary: {
          summary: summaryDraft.trim(),
          decisions: cleanedDecisions,
          topics: cleanedTopics,
          action_items: cleanedActions,
        },
      });
      setEditingSummary(false);
      onProtocolUpdated?.();
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSummary(false);
    }
  };

  const handleStartEditTurn = (turn: GroupedTurn) => {
    setEditingTurnId(turn.id);
    setEditSpeakerName(turn.speakerLabel);
    setEditTurnText(turn.paragraphs.map((p) => p.text).join(' '));
  };

  const handleSaveTurnEdit = async (turn: GroupedTurn) => {
    if (!token || savingEdit) return;
    setSummaryError(null);
    setSavingEdit(true);
    try {
      const payload: {
        speaker_overrides?: Record<string, string>;
        segment_edits?: Record<string, string>;
      } = {};
      if (
        editSpeakerName.trim() &&
        editSpeakerName.trim() !== turn.speakerLabel
      ) {
        payload.speaker_overrides = {
          [turn.speakerKey]: editSpeakerName.trim(),
          [turn.speakerLabel]: editSpeakerName.trim(),
        };
      }
      const joinedOriginal = turn.paragraphs.map((p) => p.text).join(' ');
      const trimmedEdit = editTurnText.trim();
      if (trimmedEdit && trimmedEdit !== joinedOriginal) {
        payload.segment_edits = {
          [turn.id]: trimmedEdit,
        };
      }
      if (payload.speaker_overrides || payload.segment_edits) {
        await updateRecordingProtocol(token, recordingId, payload);
        if (payload.segment_edits) {
          const detected = extractGlossarySuggestions(
            joinedOriginal,
            trimmedEdit
          ).filter((s) => termReplacements[s.from] !== s.to);
          if (detected.length > 0) {
            setLearnedSuggestions(
              detected.map((s) => ({ ...s, status: 'pending' as const }))
            );
            setLearnedAnchorTurnId(turn.id);
          }
        }
        onProtocolUpdated?.();
      }
      setEditingTurnId(null);
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleAddTermReplacement = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanFrom = termFrom.trim();
    const cleanTo = termTo.trim();
    if (!token || savingTermRef.current || !cleanFrom || !cleanTo) return;
    savingTermRef.current = true;
    setSummaryError(null);
    setTermSavedNotice(null);
    setSavingTerm(true);
    try {
      if (saveTermGlobally && cleanFrom.length >= 2 && cleanFrom !== cleanTo) {
        await upsertGlossaryEntries(token, {
          scope: 'auto',
          term: cleanTo,
          aliases: [cleanFrom],
        });
        setTermSavedNotice(
          tr(
            '„{from} → {to}“ dauerhaft im Glossar gespeichert.',
            'Saved “{from} → {to}” permanently to Glossary.',
            { from: cleanFrom, to: cleanTo }
          )
        );
        onGlossaryUpdated?.();
      } else {
        await updateRecordingProtocol(token, recordingId, {
          term_replacements: {
            [cleanFrom]: cleanTo,
          },
        });
      }
      setTermFrom('');
      setTermTo('');
      onProtocolUpdated?.();
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    } finally {
      savingTermRef.current = false;
      setSavingTerm(false);
    }
  };

  const handleAcceptLearnedSuggestion = async (
    fromTerm: string,
    toTerm: string
  ) => {
    if (!token) return;
    setSummaryError(null);
    setLearnedSuggestions((prev) =>
      prev.map((item) =>
        item.from === fromTerm && item.to === toTerm
          ? { ...item, status: 'saving' }
          : item
      )
    );
    try {
      await upsertGlossaryEntries(token, {
        scope: 'auto',
        term: toTerm,
        aliases: [fromTerm],
      });
      setLearnedSuggestions((prev) =>
        prev.map((item) =>
          item.from === fromTerm && item.to === toTerm
            ? { ...item, status: 'saved' }
            : item
        )
      );
      onGlossaryUpdated?.();
      onProtocolUpdated?.();
    } catch (err) {
      setLearnedSuggestions((prev) =>
        prev.map((item) =>
          item.from === fromTerm && item.to === toTerm
            ? { ...item, status: 'pending' }
            : item
        )
      );
      setSummaryError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePromoteTermReplacement = async (
    fromTerm: string,
    toTerm: string
  ) => {
    if (
      !token ||
      savingTermRef.current ||
      fromTerm.length < 2 ||
      fromTerm === toTerm
    ) {
      return;
    }
    savingTermRef.current = true;
    setSummaryError(null);
    setTermSavedNotice(null);
    setSavingTerm(true);
    try {
      await upsertGlossaryEntries(token, {
        scope: 'auto',
        term: toTerm,
        aliases: [fromTerm],
      });
      setTermSavedNotice(
        tr(
          '„{from} → {to}“ dauerhaft im Glossar gespeichert.',
          'Saved “{from} → {to}” permanently to Glossary.',
          { from: fromTerm, to: toTerm }
        )
      );
      onGlossaryUpdated?.();
      onProtocolUpdated?.();
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    } finally {
      savingTermRef.current = false;
      setSavingTerm(false);
    }
  };

  const handleRemoveTermReplacement = async (key: string) => {
    if (!token || savingTerm) return;
    const previousValue = termReplacements[key] ?? '';
    setSummaryError(null);
    setSavingTerm(true);
    try {
      await updateRecordingProtocol(token, recordingId, {
        term_replacements: {
          [key]: '',
        },
      });
      if (previousValue) {
        if (removedTermUndoTimerRef.current) {
          window.clearTimeout(removedTermUndoTimerRef.current);
        }
        setRemovedTermUndo({ from: key, to: previousValue });
        removedTermUndoTimerRef.current = window.setTimeout(() => {
          setRemovedTermUndo(null);
        }, 6500);
      }
      onProtocolUpdated?.();
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTerm(false);
    }
  };

  const handleRestoreRemovedTerm = async () => {
    if (!token || !removedTermUndo || savingTerm) return;
    const target = removedTermUndo;
    if (removedTermUndoTimerRef.current) {
      window.clearTimeout(removedTermUndoTimerRef.current);
      removedTermUndoTimerRef.current = null;
    }
    setRemovedTermUndo(null);
    setSummaryError(null);
    setSavingTerm(true);
    try {
      await updateRecordingProtocol(token, recordingId, {
        term_replacements: {
          [target.from]: target.to,
        },
      });
      onProtocolUpdated?.();
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTerm(false);
    }
  };

  useEffect(() => {
    return () => {
      if (removedTermUndoTimerRef.current) {
        window.clearTimeout(removedTermUndoTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === '/') {
        const searchInput = document.querySelector<HTMLInputElement>(
          '#segment-search input'
        );
        if (searchInput) {
          e.preventDefault();
          searchInput.focus();
          searchInput.select();
        }
        return;
      }
      if (
        (e.key === 'j' || e.key === 'k') &&
        !editingTurnId &&
        !editingSummary &&
        groupedTurns.length > 0
      ) {
        e.preventDefault();
        const curIdx = kbActiveTurnId
          ? groupedTurns.findIndex((t) => t.id === kbActiveTurnId)
          : -1;
        const nextIdx =
          e.key === 'j'
            ? curIdx < 0
              ? 0
              : Math.min(groupedTurns.length - 1, curIdx + 1)
            : curIdx <= 0
              ? 0
              : curIdx - 1;
        const nextTurn = groupedTurns[nextIdx];
        if (nextTurn) {
          setKbActiveTurnId(nextTurn.id);
          const el = document.getElementById(`seg-${nextTurn.id}`);
          el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingSummary, editingTurnId, groupedTurns, kbActiveTurnId]);

  const requestCancelTurnEdit = (turn: GroupedTurn) => {
    const origText = turn.paragraphs.map((p) => p.text).join(' ');
    const isDirty =
      editSpeakerName.trim() !== turn.speakerLabel ||
      editTurnText.trim() !== origText;
    if (isDirty) {
      setConfirmDiscardTurnEdit(true);
      return;
    }
    setEditingTurnId(null);
  };

  const totalSpeechSec = useMemo(() => {
    return Math.max(
      1,
      sources.reduce((acc, s) => acc + (s.speech_seconds || 0), 0)
    );
  }, [sources]);

  const activeTermEntries = Object.entries(termReplacements);
  const instance = getInstanceInfo();
  const llmSummaryEnabled = Boolean(instance.llmSummaryEnabled);
  const hasVisibleLearnedAnchor = Boolean(
    learnedAnchorTurnId &&
      groupedTurns.some((turn) => turn.id === learnedAnchorTurnId)
  );

  const renderGlossaryLearnBar = (className = '') => (
    <div
      data-testid="glossary-learn-bar"
      className={`rounded-lg border border-[var(--color-border)] bg-[var(--color-background-surface)] px-3 py-2 ${className}`.trim()}
    >
      <HStack justify="between" vAlign="center" gap={2} wrap="wrap">
        <HStack gap={2} vAlign="center" wrap="wrap">
          <BookOpen className="h-3.5 w-3.5 shrink-0 wl-text-accent" />
          <Text type="supporting" color="secondary">
            {tr(
              'Für künftige Meetings ins Glossar übernehmen?',
              'Save correction to Glossary for future meetings?'
            )}
          </Text>
          {learnedSuggestions.map((item) => {
            const isSaved = item.status === 'saved';
            const isSaving = item.status === 'saving';
            return (
              <button
                key={`${item.from}::${item.to}`}
                type="button"
                disabled={isSaved || isSaving}
                onClick={() =>
                  handleAcceptLearnedSuggestion(item.from, item.to)
                }
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] transition-colors ${
                  isSaved
                    ? 'border-[var(--color-border)] bg-[var(--color-background-muted)] text-[var(--color-text-secondary)] cursor-default'
                    : 'border-[var(--color-border)] bg-[var(--color-background-muted)] text-[var(--color-text-primary)] hover:border-[var(--wl-accent)] cursor-pointer'
                }`}
              >
                {isSaved ? (
                  <Check className="h-3 w-3 wl-text-accent" />
                ) : (
                  <Plus className="h-3 w-3 wl-text-accent" />
                )}
                <span className="line-through text-[var(--color-text-secondary)]">
                  {item.from}
                </span>
                <span className="text-[var(--color-text-secondary)]">→</span>
                <strong className="font-semibold">{item.to}</strong>
              </button>
            );
          })}
        </HStack>
        <IconButton
          variant="ghost"
          size="sm"
          label={tr('Vorschlag schließen', 'Dismiss suggestion')}
          icon={<X className="h-3.5 w-3.5" />}
          onClick={() => {
            setLearnedSuggestions([]);
            setLearnedAnchorTurnId(null);
          }}
        />
      </HStack>
    </div>
  );

  const showAskAi = Boolean(
    isOperator &&
      llmSummaryEnabled &&
      processing === 'completed' &&
      (segments.length > 0 ||
        Boolean(summary) ||
        notes.trim().length > 0 ||
        keyframes.length > 0)
  );
  const showSummarySection = Boolean(
    (summary || (isOperator && segments.length > 0)) &&
      !(participation === 'capturing' && !summary && !editingSummary)
  );
  const showNotesSection = Boolean(isOperator || notes.trim().length > 0);
  const hasContextRail = showAskAi || showSummarySection || showNotesSection;
  const useTwoColumnSplit = hasContextRail && !editingSummary;

  const MAX_VISIBLE_SPEAKERS = 5;
  const hiddenSpeakerCount = Math.max(0, sources.length - MAX_VISIBLE_SPEAKERS);
  const visibleSources = useMemo(() => {
    if (showAllSpeakers || sources.length <= MAX_VISIBLE_SPEAKERS) {
      return sources;
    }
    const base = sources.slice(0, MAX_VISIBLE_SPEAKERS);
    if (selectedSourceFilter) {
      const selectedSrc = sources.find(
        (s) => getSourceFilterKey(s) === selectedSourceFilter
      );
      if (selectedSrc && !base.includes(selectedSrc)) {
        return [...base, selectedSrc];
      }
    }
    return base;
  }, [selectedSourceFilter, showAllSpeakers, sources]);

  return (
    <VStack gap={4}>
      {summaryError && (
        <Banner
          status="error"
          container="card"
          title={summaryError}
          isDismissable
          onDismiss={() => setSummaryError(null)}
        />
      )}

      {removedTermUndo && (
        <Banner
          status="info"
          container="card"
          title={tr(
            'Korrektur „{from} → {to}“ entfernt.',
            'Correction “{from} → {to}” removed.',
            { from: removedTermUndo.from, to: removedTermUndo.to }
          )}
          endContent={
            <Button
              variant="secondary"
              size="sm"
              icon={<RotateCcw className="h-3.5 w-3.5" />}
              label={tr('Rückgängig', 'Undo')}
              onClick={() => void handleRestoreRemovedTerm()}
            />
          }
          isDismissable
          onDismiss={() => setRemovedTermUndo(null)}
        />
      )}

      <div
        className={
          useTwoColumnSplit
            ? 'grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start'
            : 'flex flex-col gap-4'
        }
      >
        {hasContextRail && (
          <aside
            className={
              useTwoColumnSplit
                ? 'order-1 lg:order-2 lg:col-span-5 xl:col-span-4 lg:sticky lg:top-14 lg:border-s lg:border-[var(--color-border)] lg:ps-6 min-w-0'
                : 'min-w-0'
            }
          >
            <VStack gap={4}>
              {showAskAi && (
                <AskProtocolBox
                  token={token}
                  recordingId={recordingId}
                  variant="inline"
                  onSelectCitation={handleSelectAskCitation}
                />
              )}

              {/* 1. Flat Editorial Summary & Action Items (no nested cards) */}
              <ProtocolSummarySection
                summary={summary}
                participation={participation}
                isOperator={isOperator}
                hasSegments={segments.length > 0}
                llmSummaryEnabled={llmSummaryEnabled}
                summaryTemplates={summaryTemplates}
                effectiveSelectedTemplateId={effectiveSelectedTemplateId}
                generatingSummary={generatingSummary}
                editingSummary={editingSummary}
                savingSummary={savingSummary}
                summaryDraft={summaryDraft}
                decisionsDraft={decisionsDraft}
                topicsDraft={topicsDraft}
                actionItemsDraft={actionItemsDraft}
                timeOriginUtc={timeOriginUtc}
                onSelectTemplate={(val) => {
                  templateUserPickedRef.current = true;
                  setSelectedTemplateId(val);
                }}
                onGenerateSummary={handleGenerateSummary}
                onStartEditSummary={handleStartEditSummary}
                onCancelEditSummary={() => setEditingSummary(false)}
                onSaveSummaryDraft={() => {
                  void handleSaveSummaryDraft();
                }}
                onSummaryDraftChange={setSummaryDraft}
                onDecisionsDraftChange={setDecisionsDraft}
                onTopicsDraftChange={setTopicsDraft}
                onActionItemsDraftChange={setActionItemsDraft}
                onJumpToOffset={jumpToProtocolOffset}
              />

              {/* 1b. Hybrid Notes Scratchpad (live during capture & post-call) */}
              <ProtocolNotesSection
                notesSectionRef={notesSectionRef}
                notesFocusedRef={notesFocusedRef}
                notesDraftRef={notesDraftRef}
                lastSavedNotesRef={lastSavedNotesRef}
                isOperator={isOperator}
                participation={participation}
                notes={notes}
                notesDraft={notesDraft}
                notesExpanded={notesExpanded}
                notesSaveState={notesSaveState}
                llmSummaryEnabled={llmSummaryEnabled}
                blendNotes={blendNotes}
                savingBlendToggle={savingBlendToggle}
                hasSegments={segments.length > 0}
                notesDirtySinceSummary={notesDirtySinceSummary}
                hasSummary={Boolean(summary)}
                generatingSummary={generatingSummary}
                onExpand={() => setNotesExpanded(true)}
                onCollapse={() => setNotesExpanded(false)}
                onNotesChange={handleNotesChange}
                onSaveNotesNow={saveNotesNow}
                onToggleBlendNotes={handleToggleBlendNotes}
                onGenerateSummary={handleGenerateSummary}
              />
            </VStack>
          </aside>
        )}

        <div
          className={
            useTwoColumnSplit
              ? 'order-2 lg:order-1 lg:col-span-7 xl:col-span-8 min-w-0'
              : 'min-w-0'
          }
        >
          <VStack gap={4}>
            {/* Single Unified Search + Speaker Filter Toolbar */}
            <VStack gap={2}>
              <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
                <div
                  id="segment-search"
                  className="flex flex-1 min-w-[220px] max-w-md items-center gap-2"
                  onKeyDownCapture={(e) => {
                    if (e.key === 'Escape' && searchQuery) {
                      e.stopPropagation();
                      setSearchQuery('');
                    }
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <TextInput
                      type="search"
                      size="sm"
                      label={tr('Im Transkript suchen', 'Search transcript')}
                      isLabelHidden
                      value={searchQuery}
                      onChange={setSearchQuery}
                      hasClear
                      placeholder={tr(
                        'Im Protokoll suchen…',
                        'Search protocol…'
                      )}
                      startIcon={<Search className="h-3.5 w-3.5" />}
                    />
                  </div>
                  {deferredSearchQuery.trim() && (
                    <span
                      className="shrink-0 rounded-full border border-[var(--color-border)] bg-[var(--color-background-muted)] px-2 py-0.5 text-[12px] font-medium tabular-nums text-[var(--color-text-secondary)]"
                      aria-live="polite"
                    >
                      {groupedTurns.length} / {segments.length}
                    </span>
                  )}
                </div>

                {isOperator && (
                  <Button
                    variant={showTermBar ? 'secondary' : 'ghost'}
                    size="sm"
                    aria-expanded={showTermBar}
                    icon={<Replace className="h-3.5 w-3.5" />}
                    label={
                      activeTermEntries.length > 0
                        ? `${tr('Korrekturen', 'Corrections')} (${activeTermEntries.length})`
                        : tr('Korrekturen', 'Corrections')
                    }
                    onClick={() => setShowTermBar((v) => !v)}
                  />
                )}
              </HStack>

              {sources.length > 0 && (
                <HStack gap={1.5} wrap="wrap" vAlign="center">
                  <button
                    type="button"
                    aria-pressed={!selectedSourceFilter}
                    onClick={() => onSelectedSourceFilterChange('')}
                    className={`wl-speaker-chip ${!selectedSourceFilter ? 'active' : ''}`}
                  >
                    <span>{allSpeakersLabel}</span>
                  </button>
                  {visibleSources.map((src, idx) => {
                    const filterKey = getSourceFilterKey(src);
                    const isSelected = selectedSourceFilter === filterKey;
                    const pct = Math.min(
                      100,
                      Math.round(
                        ((src.speech_seconds || 0) / totalSpeechSec) * 100
                      )
                    );
                    const name =
                      src.participant_name ||
                      src.speaker_label ||
                      tr('Teilnehmer {index}', 'Participant {index}', {
                        index: idx + 1,
                      });
                    return (
                      <button
                        key={filterKey}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() =>
                          onSelectedSourceFilterChange(
                            isSelected ? '' : filterKey
                          )
                        }
                        className={`wl-speaker-chip ${isSelected ? 'active' : ''}`}
                        title={name}
                      >
                        <span className="wl-speaker-chip-label" dir="auto">
                          {name}
                        </span>
                        <span className="wl-speaker-chip-pct">
                          {formatPercent(pct, lang)}
                        </span>
                      </button>
                    );
                  })}
                  {hiddenSpeakerCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAllSpeakers((v) => !v)}
                      className="wl-speaker-chip"
                    >
                      <span>
                        {showAllSpeakers
                          ? tr('Weniger', 'Show less')
                          : tr('+{count} mehr', '+{count} more', {
                              count: hiddenSpeakerCount,
                            })}
                      </span>
                    </button>
                  )}
                </HStack>
              )}

        {/* Progressive-Disclosure Term Replacement Bar */}
        {isOperator && showTermBar && (
          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-background-surface)] p-3">
            <VStack gap={2}>
              <form
                onSubmit={handleAddTermReplacement}
                className="flex flex-wrap items-center gap-2"
              >
                <div className="w-44 max-w-full">
                  <TextInput
                    size="sm"
                    label={tr('Falsch erkannt', 'Misheard term')}
                    isLabelHidden
                    value={termFrom}
                    onChange={setTermFrom}
                    placeholder={tr('Falsch erkannt…', 'Misheard…')}
                  />
                </div>
                <span className="text-[13px] text-[var(--color-text-secondary)]">
                  →
                </span>
                <div className="w-44 max-w-full">
                  <TextInput
                    size="sm"
                    label={tr('Korrektur', 'Replacement')}
                    isLabelHidden
                    value={termTo}
                    onChange={setTermTo}
                    placeholder={tr('Korrektur…', 'Replacement…')}
                  />
                </div>
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  isLoading={savingTerm}
                  isDisabled={!termFrom.trim() || !termTo.trim()}
                  label={tr('Ersetzen', 'Replace')}
                />
                <label className="inline-flex min-h-[32px] items-center gap-2 py-1 text-[13px] text-[var(--color-text-secondary)] cursor-pointer select-none ms-1">
                  <input
                    type="checkbox"
                    checked={saveTermGlobally}
                    onChange={(e) => setSaveTermGlobally(e.target.checked)}
                    style={{ accentColor: 'var(--wl-accent)' }}
                    className="h-4 w-4 rounded border-[var(--color-border)] cursor-pointer"
                  />
                  <span>
                    {tr(
                      'Auch dauerhaft ins Glossar übernehmen',
                      'Also save permanently to Glossary'
                    )}
                  </span>
                </label>
                {onOpenGlossary && (
                  <div className="ms-auto">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      icon={<BookOpen className="h-3.5 w-3.5" />}
                      label={tr('Glossar öffnen', 'Open Glossary')}
                      onClick={onOpenGlossary}
                    />
                  </div>
                )}
              </form>

              {termSavedNotice && (
                <Text type="supporting" color="secondary">
                  {termSavedNotice}
                </Text>
              )}

              {activeTermEntries.length > 0 && (
                <HStack gap={1.5} wrap="wrap" vAlign="center">
                  {activeTermEntries.map(([fromTerm, toTerm]) => (
                    <span
                      key={fromTerm}
                      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--color-border)] bg-[var(--color-background-muted)] px-2.5 py-0.5 text-[12px]"
                    >
                      <span className="line-through text-[var(--color-text-secondary)]">
                        {fromTerm}
                      </span>
                      <span className="text-[var(--color-text-secondary)]">
                        →
                      </span>
                      <strong className="font-semibold text-[var(--color-text-primary)]">
                        {toTerm}
                      </strong>
                      {fromTerm.length >= 2 && fromTerm !== toTerm && (
                        <button
                          type="button"
                          disabled={savingTerm}
                          onClick={() =>
                            handlePromoteTermReplacement(fromTerm, toTerm)
                          }
                          className="wl-icon-hit rounded-full text-[var(--color-text-secondary)] hover:bg-[var(--color-background-surface)] hover:text-[var(--color-text-primary)] cursor-pointer disabled:opacity-50"
                          aria-label={tr(
                            '{from} → {to} dauerhaft ins Glossar übernehmen',
                            'Save {from} → {to} permanently to Glossary',
                            { from: fromTerm, to: toTerm }
                          )}
                          title={tr(
                            'Dauerhaft ins Glossar übernehmen',
                            'Save permanently to Glossary'
                          )}
                        >
                          <BookOpen className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveTermReplacement(fromTerm)}
                        className="wl-icon-hit rounded-full text-[var(--color-text-secondary)] hover:bg-[var(--color-background-surface)] hover:text-[var(--color-text-primary)] cursor-pointer"
                        aria-label={tr('{term} entfernen', 'Remove {term}', {
                          term: fromTerm,
                        })}
                        title={tr('Entfernen', 'Remove')}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </span>
                  ))}
                </HStack>
              )}
            </VStack>
          </div>
        )}

        {/* Fallback Glossary Learning Bar when anchored turn is hidden by filters */}
        {isOperator &&
          learnedSuggestions.length > 0 &&
          !hasVisibleLearnedAnchor &&
          renderGlossaryLearnBar()}
      </VStack>

      {/* Editorial Transcript Stream */}
      <div id="transcript-view">
        {timelineItems.length === 0 ? (
          <EmptyState
            headingLevel={2}
            icon={
              participation === 'capturing' ? (
                <LiveWaveform />
              ) : (
                <FileText className="h-8 w-8" />
              )
            }
            title={
              segments.length === 0 &&
              keyframes.length === 0 &&
              pauseWindows.length === 0 &&
              optedOutWindows.length === 0
                ? participation === 'capturing'
                  ? tr(
                      'Hört zu — warte auf erste gesprochene Sätze…',
                      'Listening — waiting for first spoken statements…'
                    )
                  : processing === 'processing' || processing === 'pending'
                    ? tr(
                        'Spracherkennung erstellt das Wortprotokoll…',
                        'Local speech recognition is transcribing…'
                      )
                    : tr(
                        'Kein Transkript für diese Sitzung vorhanden',
                        'No transcript available for this session'
                      )
                : tr(
                    'Keine Segmente für diesen Filter gefunden',
                    'No segments match this filter'
                  )
            }
            description={
              segments.length === 0 &&
              keyframes.length === 0 &&
              pauseWindows.length === 0 &&
              optedOutWindows.length === 0
                ? tr(
                    'Sobald im Gespräch gesprochen wird, erscheinen die Wortbeiträge hier automatisch nach Sprechern getrennt.',
                    'As soon as participants speak, statements appear here automatically separated by speaker.'
                  )
                : tr(
                    'Passen Sie den Suchbegriff oder den gewählten Sprecherfilter an.',
                    'Adjust your search query or clear the active speaker filter.'
                  )
            }
            actions={
              (searchQuery || selectedSourceFilter) && (
                <Button
                  variant="secondary"
                  size="sm"
                  label={tr('Filter zurücksetzen', 'Reset filters')}
                  onClick={() => {
                    setSearchQuery('');
                    onSelectedSourceFilterChange('');
                  }}
                />
              )
            }
          />
        ) : (
          <div className="divide-y divide-[var(--color-border)]">
            {timelineItems.map((item) => {
              if (item.kind === 'pause') {
                const pw = item.pause;
                const startLbl = formatWallClockTime(
                  pw.offset_seconds,
                  timeOriginUtc
                );
                const endLbl =
                  pw.end_offset_seconds != null
                    ? formatWallClockTime(pw.end_offset_seconds, timeOriginUtc)
                    : tr('laufend', 'ongoing');
                return (
                  <div
                    key={`pause-${item.index}-${pw.started_at}`}
                    className="wl-turn-row"
                  >
                    <HStack gap={3} vAlign="start">
                      <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full wl-warn-badge">
                        <Pause className="h-3.5 w-3.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <HStack gap={2} vAlign="center" wrap="wrap">
                          <Token
                            size="sm"
                            color="orange"
                            label={tr(
                              'Off-the-Record-Pause',
                              'Off-the-Record Pause'
                            )}
                          />
                          <Text
                            type="supporting"
                            color="secondary"
                            hasTabularNumbers
                          >
                            {startLbl} – {endLbl}
                          </Text>
                          {pw.by && (
                            <Text type="supporting" color="secondary">
                              · {pw.by}
                            </Text>
                          )}
                        </HStack>
                        <Text type="supporting" color="secondary">
                          {tr(
                            'Aufnahme im Konferenz-Chat pausiert — weder Audio noch Bildschirmfreigaben wurden in diesem Zeitraum erfasst.',
                            'Recording paused via meeting chat — neither audio nor screen-share slides were captured during this interval.'
                          )}
                        </Text>
                      </div>
                    </HStack>
                  </div>
                );
              }
              if (item.kind === 'opted_out') {
                const ow = item.window;
                const startLbl = formatWallClockTime(
                  ow.offset_seconds,
                  timeOriginUtc
                );
                const endLbl =
                  ow.end_offset_seconds != null
                    ? formatWallClockTime(ow.end_offset_seconds, timeOriginUtc)
                    : tr('laufend', 'ongoing');
                return (
                  <div
                    key={`optout-${item.index}-${ow.started_at}`}
                    data-testid="opted-out-comment-row"
                    className="wl-turn-row"
                  >
                    <HStack gap={3} vAlign="start">
                      <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--color-background-muted)] text-[var(--color-text-secondary)]">
                        <MicOff className="h-3.5 w-3.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <HStack gap={2} vAlign="center" wrap="wrap">
                          <Token
                            size="sm"
                            color="gray"
                            label={tr(
                              'Auf Wunsch ausgenommen',
                              'Omitted (opt-out)'
                            )}
                          />
                          <Text
                            type="supporting"
                            color="secondary"
                            hasTabularNumbers
                          >
                            {startLbl} – {endLbl}
                          </Text>
                        </HStack>
                        <Text type="supporting" color="secondary">
                          {tr(
                            'Teilnehmende haben die Aufzeichnung im Konferenz-Chat ausgenommen.',
                            'Participant opted out of recording via meeting chat.'
                          )}
                        </Text>
                      </div>
                    </HStack>
                  </div>
                );
              }
              if (item.kind === 'keyframe') {
                const kf = item.keyframe;
                const kfFilterKey = kf.participant_id
                  ? `participant:${kf.participant_id}`
                  : `source:${kf.provider_source_id}`;
                return (
                  <KeyframeTimelineCard
                    key={`kf-${kf.id}`}
                    keyframe={kf}
                    blobUrl={keyframeBlobUrls[kf.id]}
                    hasError={Boolean(keyframeErrors[kf.id])}
                    timeLabel={formatWallClockTime(
                      kf.offset_seconds,
                      timeOriginUtc
                    )}
                    badgeLabel={kStr.screenShareBadge}
                    altLabel={kStr.slideSnapshotAlt}
                    loadingLabel={kStr.loadingSlide}
                    unavailableLabel={kStr.slideUnavailable}
                    openPreviewLabel={kStr.openPreview}
                    deleteLabel={kStr.deleteSlide}
                    isOperator={isOperator}
                    isActiveFilter={selectedSourceFilter === kfFilterKey}
                    isCited={citedElementId === `keyframe-${kf.id}`}
                    onToggleFilter={() =>
                      onSelectedSourceFilterChange(
                        selectedSourceFilter === kfFilterKey ? '' : kfFilterKey
                      )
                    }
                    onRequestLoad={requestKeyframeImage}
                    onOpenPreview={(target) => {
                      requestKeyframeImage(target);
                      setPreviewKeyframe(target);
                    }}
                    onRequestDelete={setConfirmDeleteKeyframe}
                  />
                );
              }
              const turn = item.turn;
              const isCopied = copiedTurnId === turn.id;
              const isBound = turn.attributionStatus === 'bound';
              const isPlaying = playingTurnId === turn.id;
              const isLoadingAudio = loadingAudioTurnId === turn.id;
              const isEditing = editingTurnId === turn.id;

              return (
                <div
                  key={turn.id}
                  id={`seg-${turn.id}`}
                  tabIndex={-1}
                  className={`group wl-turn-row ${
                    citedElementId === `seg-${turn.id}` ? 'wl-turn-cited' : ''
                  } ${isPlaying ? 'wl-turn-playing' : ''} ${
                    kbActiveTurnId === turn.id ? 'wl-turn-kb-active' : ''
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <span className="wl-turn-avatar" aria-hidden="true">
                      {turnInitials(turn.speakerLabel)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            dir="auto"
                            onClick={() =>
                              onSelectedSourceFilterChange(
                                selectedSourceFilter === turn.filterKey
                                  ? ''
                                  : turn.filterKey
                              )
                            }
                            className={`inline-flex min-h-[24px] items-center text-start font-semibold text-[14px] leading-snug cursor-pointer wl-break-anywhere ${
                              selectedSourceFilter === turn.filterKey
                                ? 'wl-text-accent'
                                : 'text-[var(--color-text-primary)] wl-hover-accent'
                            }`}
                          >
                            {turn.speakerLabel}
                          </button>
                          <span className="text-[13px] leading-snug tabular-nums text-[var(--color-text-secondary)]">
                            {formatWallClockTime(turn.start, timeOriginUtc)} –{' '}
                            {formatWallClockTime(turn.end, timeOriginUtc)}
                          </span>

                          {/* Click-to-Listen Audio Snippet Playback */}
                          {audioAvailable && token && (
                            <button
                              type="button"
                              onClick={() => handlePlaySnippet(turn)}
                              disabled={isLoadingAudio}
                              className={`wl-audio-btn inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] leading-4 font-medium transition-colors cursor-pointer ${
                                isPlaying
                                  ? 'wl-audio-playing'
                                  : 'bg-[var(--color-background-muted)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]'
                              }`}
                              title={tr(
                                'Originalton dieser Stelle anhören',
                                'Listen to isolated speaker audio snippet'
                              )}
                            >
                              {isPlaying ? (
                                <LiveWaveform />
                              ) : (
                                <Play className="h-3 w-3" />
                              )}
                              <span>
                                {isLoadingAudio
                                  ? tr('Lädt…', 'Loading…')
                                  : isPlaying
                                    ? tr('Stopp', 'Stop')
                                    : tr('Anhören', 'Listen')}
                              </span>
                            </button>
                          )}

                          {!isBound && (
                            <span
                              title={tr(
                                'Diese Audiospur konnte im Konferenz-Client keiner eindeutigen Teilnehmer-Sitzung zugeordnet werden.',
                                'This audio track could not be bound to a verified participant session in the conference client.'
                              )}
                            >
                              <Token
                                size="sm"
                                color="gray"
                                label={localizeAttributionStatus(
                                  turn.attributionStatus,
                                  lang,
                                  ATTRIBUTION_STATUS_LABELS
                                )}
                              />
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1 wl-row-actions">
                          {isOperator && (
                            <button
                              type="button"
                              className="wl-row-action-btn"
                              aria-label={tr(
                                'Sprecher oder Text korrigieren',
                                'Edit speaker or text'
                              )}
                              title={tr(
                                'Sprecher oder Text korrigieren',
                                'Edit speaker or text'
                              )}
                              onClick={() => handleStartEditTurn(turn)}
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            className="wl-row-action-btn"
                            aria-label={tr('Beitrag kopieren', 'Copy statement')}
                            title={
                              isCopied
                                ? tr('Kopiert!', 'Copied!')
                                : tr('Beitrag kopieren', 'Copy statement')
                            }
                            onClick={() => handleCopyTurn(turn)}
                          >
                            {isCopied ? (
                              <Check className="h-3.5 w-3.5 wl-text-accent wl-copy-pop" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>

                      {isEditing ? (
                        <div
                          className="mt-2 rounded-md border border-[var(--color-border)] bg-[var(--color-background-muted)] p-3"
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.stopPropagation();
                              requestCancelTurnEdit(turn);
                            }
                          }}
                        >
                          <VStack gap={2}>
                            <div className="w-72 max-w-full">
                              <TextInput
                                size="sm"
                                label={tr(
                                  'Sprechername (für alle Beiträge dieser Quelle)',
                                  'Speaker name (applies to all turns from this source)'
                                )}
                                value={editSpeakerName}
                                onChange={setEditSpeakerName}
                              />
                            </div>
                            <div>
                              <label
                                htmlFor={`turn-edit-text-${turn.id}`}
                                className="block text-[12px] font-medium text-[var(--color-text-secondary)] mb-1"
                              >
                                {tr(
                                  'Protokolltext dieses Beitrags',
                                  'Statement text'
                                )}
                              </label>
                              <textarea
                                id={`turn-edit-text-${turn.id}`}
                                dir="auto"
                                value={editTurnText}
                                onChange={(e) =>
                                  setEditTurnText(e.target.value)
                                }
                                onKeyDown={(e) => {
                                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                                    e.preventDefault();
                                    void handleSaveTurnEdit(turn);
                                  }
                                }}
                                rows={3}
                                className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-background-surface)] p-2 text-[16px] md:text-[14px] leading-relaxed text-[var(--color-text-primary)] wl-focus-accent"
                              />
                            </div>
                            <HStack gap={2}>
                              <Button
                                variant="primary"
                                size="sm"
                                isLoading={savingEdit}
                                label={tr('Speichern', 'Save')}
                                onClick={() => handleSaveTurnEdit(turn)}
                              />
                              <Button
                                variant="ghost"
                                size="sm"
                                label={tr('Abbrechen', 'Cancel')}
                                onClick={() => requestCancelTurnEdit(turn)}
                              />
                            </HStack>
                          </VStack>
                        </div>
                      ) : (
                        <div className="mt-1 space-y-1.5 max-w-[74ch]">
                          {turn.paragraphs.map((para) => (
                            <p
                              key={para.id}
                              dir="auto"
                              className="m-0 text-[14px] leading-[1.6] text-[var(--color-text-primary)] wl-break-anywhere"
                            >
                              {renderHighlightedText(
                                para.text,
                                compiledSearchHighlight
                              )}
                            </p>
                          ))}
                        </div>
                      )}

                      {isOperator &&
                        !isEditing &&
                        learnedSuggestions.length > 0 &&
                        learnedAnchorTurnId === turn.id &&
                        renderGlossaryLearnBar('mt-2.5')}
                    </div>
                  </div>
                </div>
              );
            })}

            {participation === 'capturing' &&
              (isPaused ? (
                <div
                  data-testid="transcript-paused-footer"
                  className="py-3.5 px-2 flex items-center gap-2.5 text-[14px] text-[var(--color-text-secondary)]"
                >
                  <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full wl-warn-badge">
                    <Pause className="h-3 w-3" />
                  </span>
                  <span>
                    {tr(
                      'Off the Record — Aufnahme pausiert („#resume“ im Konferenz-Chat zum Fortfahren)',
                      'Off the Record — Recording paused (send “#resume” in meeting chat to continue)'
                    )}
                  </span>
                </div>
              ) : (
                <div className="py-3.5 px-2 flex items-center gap-2.5 text-[14px] text-[var(--color-text-secondary)]">
                  <LiveWaveform />
                  <span>
                    {tr(
                      'Hört aktiv zu — neue Wortbeiträge erscheinen hier automatisch…',
                      'Actively listening — new statements appear here automatically…'
                    )}
                  </span>
                </div>
              ))}
          </div>
        )}
      </div>
          </VStack>
        </div>
      </div>

      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {copiedTurnId
          ? tr(
              'Redebeitrag in die Zwischenablage kopiert.',
              'Statement copied to clipboard.'
            )
          : citationNotice}
      </span>

      <AlertDialog
        isOpen={confirmDiscardTurnEdit}
        onOpenChange={setConfirmDiscardTurnEdit}
        title={tr(
          'Ungespeicherte Änderungen verwerfen?',
          'Discard unsaved changes?'
        )}
        description={tr(
          'Ihre Korrektur an diesem Redebeitrag wurde noch nicht gespeichert.',
          'Your edit to this statement has not been saved yet.'
        )}
        actionLabel={tr('Änderungen verwerfen', 'Discard changes')}
        cancelLabel={tr('Weiter bearbeiten', 'Keep editing')}
        actionVariant="destructive"
        onAction={() => {
          setConfirmDiscardTurnEdit(false);
          setEditingTurnId(null);
        }}
      />

      {(previewKeyframe || confirmDeleteKeyframe) && (
        <Suspense fallback={null}>
          <KeyframePreviewModal
            previewKeyframe={previewKeyframe}
            confirmDeleteKeyframe={confirmDeleteKeyframe}
            deletingKeyframeId={deletingKeyframeId}
            keyframeBlobUrls={keyframeBlobUrls}
            keyframeErrors={keyframeErrors}
            timeOriginUtc={timeOriginUtc}
            isOperator={isOperator}
            onClosePreview={() => setPreviewKeyframe(null)}
            onRequestDelete={(kf) => setConfirmDeleteKeyframe(kf)}
            onCancelDelete={() => setConfirmDeleteKeyframe(null)}
            onConfirmDelete={handleConfirmDeleteKeyframe}
          />
        </Suspense>
      )}
    </VStack>
  );
}
